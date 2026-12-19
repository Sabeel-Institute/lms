import { HttpsError } from 'firebase-functions/v2/https';
import { auditedCall } from './audited';
import { deactivateStudentCoursework, reconcileStudentCoursework } from './coursework';
import { getFirestore } from 'firebase-admin/firestore';
import {
  COLLECTIONS,
  closeStretch,
  enrollmentId,
  openStretch,
  type CourseDoc,
  type EnrollmentDoc,
  type StudentDoc,
} from '@sabeel/shared';
import { noteInClass, noteOutOfClass } from './currentClasses';
import { requireCourseAdd, requireCourseScope } from './guards';
import {
  deactivateStudentAssignmentsInCourse,
  reconcileCourseAssignments,
} from './assignmentsFanout';

function assertEnrollable(student: StudentDoc): void {
  if (student.status === 'active') return;
  throw new HttpsError(
    'failed-precondition',
    student.status === 'deleted' ? 'That student account has been deleted.' : 'That student account is disabled.',
  );
}

export interface EnrollmentInput {
  studentUid: string;
  courseId: string;
}

export interface EnrollOptions {
  /** Refuse a course that is no longer running (the create-student form and an import). */
  requireRunning?: boolean;
}

export function validateEnrollment(data: unknown): EnrollmentInput {
  const d = data as { studentUid?: unknown; courseId?: unknown } | null;
  if (typeof d?.studentUid !== 'string' || !d.studentUid) {
    throw new HttpsError('invalid-argument', 'studentUid is required.');
  }
  if (typeof d.courseId !== 'string' || !d.courseId) {
    throw new HttpsError('invalid-argument', 'courseId is required.');
  }
  return { studentUid: d.studentUid, courseId: d.courseId };
}

/**
 * Enrol a student into a course, or reactivate a previous enrolment.
 *
 * The document id is `${studentUid}_${courseId}`, so re-enrolling is a `set`
 * over the SAME document rather than a second row — which keeps the listening
 * history attached to one enrolment record over time.
 *
 * No RECORDING is granted here: listening is attendance-driven and starts from
 * enrolment onward. A newly enrolled student simply appears in the roster the
 * teacher marks at the NEXT session; nothing retroactive is granted. Assignments
 * are the exception — the class's current work, independent of the register —
 * so the student gets every posted one not yet past its due date.
 */
export async function createEnrollmentRecord(callerUid: string, input: EnrollmentInput, options: EnrollOptions = {}) {
  const db = getFirestore();

  const id = enrollmentId(input.studentUid, input.courseId);
  const ref = db.collection(COLLECTIONS.enrollments).doc(id);

  /*
   * ONE ENROLMENT, ONE RECORD — held by a transaction, not by the read above
   * the write. Two taps on an "Add a student" row 24 ms apart both read "not
   * enrolled" before either wrote, both succeeded, and both were audited: the
   * student's history then said "Enrolled in Tafseer" twice, which is exactly
   * the kind of sentence that page must never print. Inside the transaction the
   * second call sees the first's write and is refused as already enrolled.
   */
  const { doc, reenrolled } = await db.runTransaction(async (tx) => {
    // The class and the student in it too: a class deleted, or renamed, as a
    // student joins is one or the other, never an enrolment in nothing or a
    // name on the student that the class no longer has.
    const [courseSnap, studentSnap, existing] = await tx.getAll(
      db.collection(COLLECTIONS.courses).doc(input.courseId),
      db.collection(COLLECTIONS.students).doc(input.studentUid),
      ref,
    );
    if (!courseSnap.exists) throw new HttpsError('not-found', 'No such course.');
    if (!studentSnap.exists) throw new HttpsError('not-found', 'No such student.');
    assertEnrollable(studentSnap.data() as StudentDoc);
    const course = courseSnap.data() as CourseDoc;
    if (options.requireRunning && !course.effectiveActive) {
      throw new HttpsError('failed-precondition', `${course.name} is archived. Choose the classes again.`);
    }
    if (existing.exists && (existing.data() as EnrollmentDoc).active) {
      throw new HttpsError('already-exists', 'That student is already in this course.');
    }
    const next: EnrollmentDoc = {
      studentUid: input.studentUid,
      courseId: input.courseId,
      cohortId: course.cohortId,
      active: true,
      // A return adds a stretch to the ones before it: every time they were
      // in the class, and so every time they were out of it, stays known.
      stretches: openStretch(existing.exists ? (existing.data() as EnrollmentDoc).stretches : [], Date.now()),
      enrolledBy: callerUid,
    };
    tx.set(ref, next);
    noteInClass(tx, input.studentUid, input.courseId, course.name);
    return { doc: next, reenrolled: existing.exists };
  });
  /*
   * A RE-ENROLMENT RESTORES; A FIRST ENROLMENT HAS NOTHING TO RESTORE.
   *
   * This is the path the app actually takes: the only re-enrol affordance staff
   * have is "Add a student", which lists anyone not currently enrolled —
   * including somebody removed earlier in the term — and calls this. So a fix
   * wired only to `setEnrollmentActive` fixed nothing a person could reach.
   *
   * Skipped for a genuinely new student, where the reconcile would be pure cost:
   * they are in no attendance snapshot, so it can only ever grant them nothing.
   */
  if (reenrolled) await reconcileCourseAssignments(db, input.courseId);
  // Assignments are the class's current work, so a NEW student gets them too:
  // every posted assignment not yet past its due date.
  await reconcileStudentCoursework(input.courseId, input.studentUid);
  return { id, ...doc, reenrolled };
}

/**
 * Enrol, and if the student is in the class already, see they have what the
 * class gives before saying so. The enrolment commits before what follows it,
 * so a failure there left a student enrolled without the class's recordings
 * or assignments, and trying again was refused as "already in this course":
 * nothing would ever give them. Both follow-ups are safe to run again.
 */
export async function enrol(callerUid: string, input: EnrollmentInput, options: EnrollOptions = {}) {
  try {
    return await createEnrollmentRecord(callerUid, input, options);
  } catch (e) {
    if (e instanceof HttpsError && e.code === 'already-exists') {
      await reconcileCourseAssignments(getFirestore(), input.courseId);
      await reconcileStudentCoursework(input.courseId, input.studentUid);
    }
    throw e;
  }
}

export const createEnrollment = auditedCall('createEnrollment', async (req, audit) => {
  const input = validateEnrollment(req.data);
  const { uid, teaches } = await requireCourseAdd(req, input.courseId);
  audit.courseId = input.courseId;
  const created = await enrol(uid, input, { requireRunning: !teaches });
  // A return through "Add a student" is a re-enrolment, and the student's
  // history reads it as one; a first enrolment says nothing extra.
  if (created.reenrolled) audit.detail = { reenrolled: true };
  return created;
});

export interface SetEnrollmentActiveInput extends EnrollmentInput {
  active: boolean;
}

export function validateSetEnrollmentActive(data: unknown): SetEnrollmentActiveInput {
  const base = validateEnrollment(data);
  const active = (data as { active?: unknown }).active;
  if (typeof active !== 'boolean') {
    throw new HttpsError('invalid-argument', 'active must be a boolean.');
  }
  return { ...base, active };
}

/**
 * Unenrol (or re-enrol) without deleting anything.
 *
 * `active: false` is what removal means here — the row, and everything hanging
 * off it, stays for the accountability record. Unenrolling turns this student's
 * obligations in the course off (history kept).
 *
 * AND THE FAN-OUT KEEPS THEM OFF: `reconcileSessionAssignments` filters its
 * target set by active enrolment, so a later edit to any session in the course
 * cannot switch them back on. Without that filter it did — the attendance
 * snapshot keeps a student's mark for ever, and the reconcile rebuilt the grants
 * from it alone.
 *
 * RE-ENROLLING restores them, here and now — `reconcileCourseAssignments` walks
 * the course's sessions and re-derives each grant from its own attendance and
 * recording. It did NOT before: nothing reconciles on an enrolment write, so a
 * returning student came back to an empty screen while the ledger and the manual
 * both told staff "re-enrolling them or republishing restores it". Two documents
 * and a comment agreed with each other and not with the code.
 */
export async function applyEnrollmentActive(input: SetEnrollmentActiveInput) {
  const db = getFirestore();
  const ref = db
    .collection(COLLECTIONS.enrollments)
    .doc(enrollmentId(input.studentUid, input.courseId));

  /*
   * READ AND WRITE IN ONE TRANSACTION, like `createEnrollmentRecord`: two
   * removals sent 24 ms apart both read "still enrolled", both wrote, both ran
   * the deactivation, and both were audited — the student's history then said
   * "Removed from Hikam" twice for one removal. Inside the transaction the
   * second sees the first's write and reports that nothing changed, which is
   * what keeps the second out of the audit log.
   *
   * THE GRANTS ARE SWITCHED EITHER WAY. The flag commits here and the grants
   * are dealt with after; a failure in between left the roster reading
   * "removed" while every grant stayed active — and a retry that stopped at
   * "nothing changed" switched nothing off, for good, since no trigger
   * reconciles an enrolment. Running the idempotent half on a no-op costs one
   * query on the press nobody makes twice; not running it costs a student
   * audio they were removed from.
   */
  const changed = await db.runTransaction(async (tx) => {
    const [snap, studentSnap, courseSnap] = await tx.getAll(
      ref,
      db.collection(COLLECTIONS.students).doc(input.studentUid),
      db.collection(COLLECTIONS.courses).doc(input.courseId),
    );
    if (!snap.exists) throw new HttpsError('not-found', 'No such enrolment.');
    // The same refusal `createEnrollmentRecord` makes: a disabled account is
    // not put back into a class, and neither are its grants.
    if (input.active) assertEnrollable(studentSnap.data() as StudentDoc);
    const current = snap.data() as EnrollmentDoc;
    if (current.active === input.active) return false;
    const update: Pick<EnrollmentDoc, 'active' | 'stretches'> = {
      active: input.active,
      stretches: (input.active ? openStretch : closeStretch)(current.stretches, Date.now()),
    };
    tx.update(ref, update);
    if (input.active) noteInClass(tx, input.studentUid, input.courseId, (courseSnap.data() as CourseDoc).name);
    else noteOutOfClass(tx, input.studentUid, input.courseId);
    return true;
  });

  if (input.active) {
    // Re-enrolling RESTORES, which is what the ledger and the manual promise —
    // and what nothing did. There is no trigger on enrolments, so the reconcile
    // has to be asked for here.
    await reconcileCourseAssignments(db, input.courseId);
    await reconcileStudentCoursework(input.courseId, input.studentUid);
  } else {
    await deactivateStudentAssignmentsInCourse(db, input.courseId, input.studentUid, { onlyIfRemoved: true });
    await deactivateStudentCoursework(input.courseId, input.studentUid);
  }
  return { studentUid: input.studentUid, courseId: input.courseId, active: input.active, changed };
}

export const setEnrollmentActive = auditedCall('setEnrollmentActive', async (req, audit) => {
  const input = validateSetEnrollmentActive(req.data);
  // The class's own: another teacher adds a student back by `createEnrollment`.
  await requireCourseScope(req, input.courseId);
  audit.courseId = input.courseId;
  // WHICH WAY. The derivation picks up the ids and drops the boolean, so the
  // log said "changed enrolment" of a removal and a return alike — and the
  // student's history, which reads these rows, could not tell a student who
  // was removed from one who came back.
  audit.detail = { active: input.active };
  const result = await applyEnrollmentActive(input);
  // A removal of somebody already removed is not a second removal.
  audit.noop = !result.changed;
  return result;
});
