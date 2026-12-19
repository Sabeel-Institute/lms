import { HttpsError } from 'firebase-functions/v2/https';
import { FieldValue, getFirestore, type Transaction } from 'firebase-admin/firestore';
import {
  COLLECTIONS,
  INSTITUTE_TIMEZONE,
  MAX_POINTS,
  canHandIn,
  canTakeBack,
  closesOn,
  gradeFits,
  gradeText,
  endsSooner,
  datesAfterClassMove,
  hasOwnDates,
  isLate,
  normalizeMarkdown,
  receivesOnJoining,
  returnsOnComingBack,
  enrollmentId,
  submissionId,
  todayInZone,
  workState,
  type AttachmentFile,
  type CourseDoc,
  type CourseworkDoc,
  type CourseworkGrading,
  type DraftDoc,
  type EnrollmentDoc,
  type Grade,
  type GradeDoc,
  type SubmissionDoc,
  type SubmissionEventDoc,
  type SubmissionState,
  isCalendarDate,
} from '@sabeel/shared';

const SUBMISSION_STATES: SubmissionState[] = ['open', 'handedIn', 'returned'];
import { auditedCall } from './audited';
import { reportedCall } from './reported';
import { PUSH_SECRETS } from './messaging';
import { isAdminCaller, requireCourseScope, requireStudent } from './guards';
import { reportError } from './sentry';
import { MEDIA_WRITE_SECRETS, deleteObject } from './mediaStore';
import { notifyDueDateMoved, notifyPosted, notifyReturned } from './notifyCoursework';
import {
  adoptHeldFiles,
  clearQueuedFiles,
  letGo,
  queuedDeletionRecord,
  reservedFormOf,
  type ReservedForm,
} from './attachments';

/**
 * Assignments: a teacher posts work to a whole class, each student hands in a
 * note and files, and the teacher grades and returns it
 * (docs/plans/ASSIGNMENTS.md; the rules are the approved proposal's, section 5).
 *
 * Every write here is a callable's. Students write one thing directly, the
 * note on their own draft (`firestore.rules`); the rest — handing in, taking
 * back, files — comes through here, where the dates are checked against the
 * institute's clock rather than the phone's.
 *
 * WHAT A STUDENT SEES OF A GRADE is `submissions.returned`, copied when the
 * work is returned. `grades/` is staff-only, and Firestore has no field-level
 * security, so a grade being written never reaches the student early.
 */

const db = () => getFirestore();
const cwRef = (id: string) => db().collection(COLLECTIONS.coursework).doc(id);
const subRef = (uid: string, cwId: string) => db().collection(COLLECTIONS.submissions).doc(submissionId(uid, cwId));
const draftRef = (uid: string, cwId: string) => db().collection(COLLECTIONS.drafts).doc(submissionId(uid, cwId));
const gradeRef = (uid: string, cwId: string) => db().collection(COLLECTIONS.grades).doc(submissionId(uid, cwId));
const today = () => todayInZone(INSTITUTE_TIMEZONE);

const MAX_TITLE = 200;
const MAX_INSTRUCTIONS = 20_000;
const MAX_REASON = 500;
const MAX_FEEDBACK = 5_000;

// ------------------------------------------------------------ validation --

function str(v: unknown, name: string, max: number, { required = true } = {}): string {
  if (typeof v !== 'string') throw new HttpsError('invalid-argument', `${name} is required.`);
  const t = v.trim();
  if (required && !t) throw new HttpsError('invalid-argument', `${name} is required.`);
  if (t.length > max) throw new HttpsError('invalid-argument', `${name} is too long (${max} characters at most).`);
  return t;
}

function calendarDate(v: unknown, name: string): string {
  if (typeof v !== 'string' || !isCalendarDate(v)) {
    throw new HttpsError('invalid-argument', `${name} is required, as YYYY-MM-DD.`);
  }
  return v;
}

/**
 * The due date and the last day late work is taken. Never written in the
 * past — nothing is born overdue — and the late-work date is never before
 * the due date. `current` is the stored pair on an edit: resending a date that
 * has since passed is not a move, so it is let through.
 */
export function validateDates(
  input: { dueDate: unknown; lateUntil: unknown },
  todayIs: string,
  current?: { dueDate: string; lateUntil: string | null },
): { dueDate: string; lateUntil: string | null } {
  const dueDate = calendarDate(input.dueDate, 'A due date');
  if (dueDate !== current?.dueDate && dueDate < todayIs) {
    throw new HttpsError('invalid-argument', 'A due date cannot be in the past.');
  }
  if (input.lateUntil === null) return { dueDate, lateUntil: null };
  const lateUntil = calendarDate(input.lateUntil, 'The last day for late work');
  if (lateUntil < dueDate) {
    throw new HttpsError('invalid-argument', 'Late work cannot end before the due date.');
  }
  if (lateUntil !== current?.lateUntil && lateUntil < todayIs) {
    throw new HttpsError('invalid-argument', 'The last day for late work cannot be in the past.');
  }
  return { dueDate, lateUntil };
}

function validateGrading(v: unknown): CourseworkGrading {
  const g = v as { kind?: unknown; outOf?: unknown } | null;
  if (g?.kind === 'scale') return { kind: 'scale' };
  if (g?.kind === 'points' && typeof g.outOf === 'number' && Number.isInteger(g.outOf) && g.outOf >= 1 && g.outOf <= MAX_POINTS) {
    return { kind: 'points', outOf: g.outOf };
  }
  throw new HttpsError('invalid-argument', `Grading is points out of a whole number from 1 to ${MAX_POINTS}, or satisfactory / needs work.`);
}

export interface CourseworkFields {
  title: string;
  instructions: string;
  dueDate: string;
  lateUntil: string | null;
  grading: CourseworkGrading;
}

function validateCourseworkFields(
  d: Record<string, unknown>,
  todayIs: string,
  current?: CourseworkDoc,
): CourseworkFields {
  return {
    title: str(d.title, 'A title', MAX_TITLE),
    instructions: str(d.instructions, 'Instructions', MAX_INSTRUCTIONS, { required: false }),
    ...validateDates({ dueDate: d.dueDate, lateUntil: d.lateUntil }, todayIs, current),
    grading: validateGrading(d.grading),
  };
}

const idOf = (v: unknown, name: string) => str(v, name, 200);

// ------------------------------------------------------------------ reads --

async function readCoursework(id: string): Promise<CourseworkDoc> {
  const snap = await cwRef(id).get();
  if (!snap.exists) throw new HttpsError('not-found', 'No such assignment.');
  return snap.data() as CourseworkDoc;
}

async function readCourseworkIn(tx: FirebaseFirestore.Transaction, id: string): Promise<CourseworkDoc> {
  const snap = await tx.get(cwRef(id));
  if (!snap.exists) throw new HttpsError('not-found', 'No such assignment.');
  return snap.data() as CourseworkDoc;
}

async function readCourse(courseId: string): Promise<CourseDoc> {
  const snap = await db().collection(COLLECTIONS.courses).doc(courseId).get();
  if (!snap.exists) throw new HttpsError('not-found', 'No such class.');
  return snap.data() as CourseDoc;
}

// --------------------------------------------------------------- fan-out --

/** A student's fresh work on an assignment, dated as the assignment is. */
function freshSubmission(cwId: string, cw: CourseworkDoc, studentUid: string): SubmissionDoc {
  return {
    studentUid,
    courseworkId: cwId,
    courseId: cw.courseId,
    cohortId: cw.cohortId,
    active: true,
    dueDate: cw.dueDate,
    lateUntil: cw.lateUntil,
    closedEarly: cw.closedAt !== null,
    state: 'open',
    attempt: 1,
    handedInAt: null,
    note: '',
    files: {},
    returned: null,
    attempts: [],
    notRequired: null,
    moreTime: null,
    assignedAt: Date.now(),
  };
}

/** The students actively enrolled in a course, read in a transaction. */
async function enrolledIn(tx: FirebaseFirestore.Transaction, courseId: string): Promise<Set<string>> {
  const snap = await tx.get(db().collection(COLLECTIONS.enrollments).where('courseId', '==', courseId).where('active', '==', true));
  return new Set(snap.docs.map((d) => d.data().studentUid as string));
}

/** Write in chunks under Firestore's batch limit. */
async function inBatches<T>(items: T[], write: (batch: FirebaseFirestore.WriteBatch, item: T) => void) {
  for (let i = 0; i < items.length; i += 400) {
    const batch = db().batch();
    for (const item of items.slice(i, i + 400)) write(batch, item);
    await batch.commit();
  }
}

/**
 * Bring one student's assignments in a course up to date with their
 * enrolment: called when they join or come back.
 *
 * WHO GETS WHAT: a student joining gets every posted assignment not yet past
 * its due date. Coming back restores the work they had, by their own dates
 * (`returnsOnComingBack`).
 */
export async function reconcileStudentCoursework(courseId: string, studentUid: string): Promise<void> {
  const todayIs = today();
  const enrollmentRef = db().collection(COLLECTIONS.enrollments).doc(enrollmentId(studentUid, courseId));
  // ONE TRANSACTION, reading the enrolment, the class's posted work and the
  // student's in it. One transaction per assignment, in turn, kept Add a
  // student waiting three seconds in a class a term old.
  await db().runTransaction(async (tx) => {
    // THE ENROLMENT IS STILL ACTIVE. A removal between this reconcile's
    // enrolment transaction and this one commits `active: false` and switches
    // the work off; without reading it here the stale reconcile gave the
    // removed student their work back (or created it) with no conflict. The
    // read makes the removal win or makes this start again after it.
    const enrollment = (await tx.get(enrollmentRef)).data() as EnrollmentDoc | undefined;
    if (enrollment?.active !== true) return;
    const posted = await tx.get(
      db().collection(COLLECTIONS.coursework).where('courseId', '==', courseId).where('status', '==', 'posted'),
    );
    const theirs = await tx.get(
      db().collection(COLLECTIONS.submissions).where('courseId', '==', courseId).where('studentUid', '==', studentUid),
    );
    const subOf = new Map(theirs.docs.map((d) => [(d.data() as SubmissionDoc).courseworkId, d.data() as SubmissionDoc]));
    for (const doc of posted.docs) {
      const cw = doc.data() as CourseworkDoc;
      const sub = subOf.get(doc.id);
      const ref = subRef(studentUid, doc.id);
      if (!sub) {
        if (receivesOnJoining(cw, todayIs)) tx.set(ref, freshSubmission(doc.id, cw, studentUid));
      } else if (!sub.active && returnsOnComingBack(sub, todayIs)) {
        tx.update(ref, { active: true });
      }
    }
  });
}

/**
 * A student left the course: their assignments leave To do; their work stays
 * as record.
 *
 * EACH BATCH CHECKS THE ENROLMENT IN ITS OWN TRANSACTION, for the reason
 * `deactivateStudentAssignmentsInCourse` gives: a re-enrolment between the
 * removal and its batches restored the work, and the stale batch switched it
 * off again while the student was back in the class.
 */
export async function deactivateStudentCoursework(courseId: string, studentUid: string): Promise<void> {
  const fdb = db();
  const enrollmentRef = fdb.collection(COLLECTIONS.enrollments).doc(enrollmentId(studentUid, courseId));
  for (;;) {
    const done = await fdb.runTransaction(async (tx) => {
      const enrolSnap = await tx.get(enrollmentRef);
      if ((enrolSnap.data() as EnrollmentDoc | undefined)?.active === true) return true;
      const snap = await tx.get(
        fdb
          .collection(COLLECTIONS.submissions)
          .where('courseId', '==', courseId)
          .where('studentUid', '==', studentUid)
          .where('active', '==', true)
          .limit(400),
      );
      for (const d of snap.docs) tx.update(d.ref, { active: false });
      return snap.empty;
    });
    if (done) break;
  }
}

// ---------------------------------------------------------------- create --

/**
 * A new assignment, saved as a draft. For one written on the form, `form` is
 * the id it reserved and the files it showed: those, held under that id, join
 * it here in the same transaction, so the assignment carries exactly the files
 * the teacher saw — not one the form lost track of. Only the caller's own held
 * files, for this class, are taken. An id already saved by the caller, in
 * this class, with these words, is this form's own save whose answer was
 * lost, and is done. Anything else is refused: with other words, Post would
 * publish what is stored while the form shows what it sent.
 */
export async function createCourseworkRecord(callerUid: string, courseId: string, fields: CourseworkFields, form?: ReservedForm) {
  const ref = form ? cwRef(form.id) : db().collection(COLLECTIONS.coursework).doc();
  let created = false;
  await db().runTransaction(async (tx) => {
    created = false;
    const [existing, courseSnap] = await tx.getAll(ref, db().collection(COLLECTIONS.courses).doc(courseId));
    if (!courseSnap.exists) throw new HttpsError('not-found', 'No such course.');
    const course = courseSnap.data() as CourseDoc;
    if (!course.effectiveActive) throw new HttpsError('failed-precondition', 'This course is archived.');
    if (existing.exists) {
      const cw = existing.data() as CourseworkDoc;
      if (cw.status !== 'draft' || cw.createdBy !== callerUid || cw.courseId !== courseId) {
        throw new HttpsError('already-exists', 'That assignment is already saved.');
      }
      const same =
        cw.title === fields.title &&
        cw.instructions === fields.instructions &&
        cw.dueDate === fields.dueDate &&
        cw.lateUntil === fields.lateUntil &&
        JSON.stringify(cw.grading) === JSON.stringify(fields.grading);
      if (!same) throw new HttpsError('failed-precondition', 'That assignment is already saved, and has changed since. Open it again to see it.');
      return;
    }
    const held = await adoptHeldFiles(tx, { kind: 'coursework', id: ref.id }, form, callerUid, courseId);
    const now = Date.now();
    const doc: CourseworkDoc = {
      courseId,
      cohortId: course.cohortId,
      ...fields,
      files: held.files,
      status: 'draft',
      closedAt: null,
      postedAt: null,
      postedBy: null,
      createdAt: now,
      createdBy: callerUid,
      updatedAt: now,
      editedAt: null,
    };
    tx.set(ref, doc);
    held.taken(tx);
    created = true;
  });
  return { id: ref.id, created };
}

export const createCoursework = auditedCall('createCoursework', async (req, audit) => {
  const d = (req.data ?? {}) as Record<string, unknown>;
  const courseId = idOf(d.courseId, 'courseId');
  const uid = await requireCourseScope(req, courseId);
  const form = reservedFormOf(d);
  // A lost-answer replay may arrive after the draft's due date has passed; the
  // same form's stored draft is what its unchanged dates are held against.
  const existing = form ? ((await cwRef(form.id).get()).data() as CourseworkDoc | undefined) : undefined;
  const current = existing && existing.createdBy === uid && existing.courseId === courseId ? existing : undefined;
  const fields = validateCourseworkFields(d, today(), current);
  audit.courseId = courseId;
  const res = await createCourseworkRecord(uid, courseId, fields, form);
  audit.targets = { courseworkId: res.id };
  audit.detail = { title: fields.title, dueDate: fields.dueDate };
  audit.noop = !res.created;
  return { id: res.id };
});

// ------------------------------------------------------------------ post --

/**
 * Send a draft to the class: everyone enrolled now receives it. A posted
 * assignment never goes back to being a draft.
 */
export async function postCourseworkRecord(callerUid: string, id: string): Promise<{ id: string; students: number }> {
  const course = await readCourse((await readCoursework(id)).courseId);
  if (!course.effectiveActive) throw new HttpsError('failed-precondition', 'This course is archived.');
  const now = Date.now();
  // ONE POST, whoever presses it. Two posts of one draft at once both read
  // 'draft', both fanned out, and both were recorded; the flip is now a
  // transaction that refuses anything already posted. The students' work is
  // made in the same one: made after it, a failure part-way left the
  // assignment posted to nobody, and Post refused as already posted.
  const students = await db().runTransaction(async (tx) => {
    const snap = await tx.get(cwRef(id));
    if (!snap.exists) throw new HttpsError('not-found', 'No such assignment.');
    const current = snap.data() as CourseworkDoc;
    if (current.status !== 'draft') throw new HttpsError('failed-precondition', 'That assignment is already posted.');
    if (current.dueDate < today()) {
      throw new HttpsError('failed-precondition', 'Its due date has passed. Move it before posting.');
    }
    const enrolled = await enrolledIn(tx, current.courseId);
    const posted: CourseworkDoc = { ...current, status: 'posted', postedAt: now, postedBy: callerUid, updatedAt: now };
    tx.update(cwRef(id), { status: 'posted', postedAt: now, postedBy: callerUid, updatedAt: now });
    for (const uid of enrolled) tx.set(subRef(uid, id), freshSubmission(id, posted, uid));
    return enrolled.size;
  });
  return { id, students };
}

export const postCoursework = auditedCall('postCoursework', async (req, audit) => {
  const id = idOf((req.data as { courseworkId?: unknown })?.courseworkId, 'courseworkId');
  const cw = await readCoursework(id);
  const uid = await requireCourseScope(req, cw.courseId);
  audit.courseId = cw.courseId;
  audit.targets = { courseworkId: id };
  const res = await postCourseworkRecord(uid, id);
  await notifyPosted(db(), id);
  audit.detail = {
    title: cw.title,
    dueDate: cw.dueDate,
    lateUntil: cw.lateUntil,
    grading: cw.grading.kind === 'points' ? `out of ${cw.grading.outOf}` : 'satisfactory / needs work',
    students: res.students,
  };
  return res;
}, PUSH_SECRETS);

// ------------------------------------------------------------------ edit --

/**
 * Change an assignment. On a posted one, a new due date or late-work date
 * reaches every student still working on it, except one whose dates are their
 * own (`hasOwnDates`: more time, or another try), whose date stands. How it
 * is graded cannot change once any grade has been saved.
 */
const FIELD_NAMES: (keyof CourseworkFields)[] = ['title', 'instructions', 'dueDate', 'lateUntil', 'grading'];

/** A value as text with its keys sorted, so a map compares by content and not by key order. */
const canonical = (v: unknown): string =>
  JSON.stringify(v, (_k, x: unknown) =>
    x && typeof x === 'object' && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)))
      : x,
  );

/**
 * What the form was opened with, when the caller says. Only shape is checked
 * here: the values are compared, never stored.
 */
function expectedFields(v: unknown): Partial<Record<keyof CourseworkFields, unknown>> | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'object' || Array.isArray(v)) {
    throw new HttpsError('invalid-argument', 'ifUnchanged is the fields the form was opened with.');
  }
  const o = v as Record<string, unknown>;
  return Object.fromEntries(FIELD_NAMES.filter((k) => k in o).map((k) => [k, o[k]]));
}

export async function updateCourseworkRecord(id: string, d: Record<string, unknown>) {
  const expected = expectedFields(d.ifUnchanged);
  const before = await readCoursework(id);
  const fields = validateCourseworkFields(d, today(), before);
  const gradingChanged = JSON.stringify(fields.grading) !== JSON.stringify(before.grading);
  if (gradingChanged) {
    // A grade saved, or one already given back: another try deletes the grade
    // being written, but the attempt it returned keeps its grade, which a new
    // scale would misread (8/10 shown as 8/100).
    const graded = await db().collection(COLLECTIONS.grades).where('courseworkId', '==', id).limit(1).get();
    const returned =
      graded.empty &&
      (await db().collection(COLLECTIONS.submissions).where('courseworkId', '==', id).get()).docs.some((s) => {
        const sub = s.data() as SubmissionDoc;
        return sub.returned !== null || sub.attempts.length > 0;
      });
    if (!graded.empty || returned) {
      throw new HttpsError('failed-precondition', 'How it is graded cannot change once a grade has been saved.');
    }
  }
  const now = Date.now();
  /*
   * ANOTHER TEACHER'S EDIT IS NOT OVERWRITTEN UNSEEN. Two people can have the
   * same assignment open; the form says what it was opened with, and a save is
   * refused when any of that has changed since. Content only: posting, closing
   * and files move the timestamps without touching what the form edits.
   */
  const todayIs = today();
  const cw = await db().runTransaction(async (tx) => {
    const snap = await tx.get(cwRef(id));
    if (!snap.exists) throw new HttpsError('not-found', 'No such assignment.');
    const current = snap.data() as CourseworkDoc;
    const alreadySaved = FIELD_NAMES.every((k) => canonical(fields[k]) === canonical(current[k]));
    if (!alreadySaved && expected && Object.entries(expected).some(([k, v]) => canonical(current[k as keyof CourseworkFields]) !== canonical(v))) {
      throw new HttpsError(
        'failed-precondition',
        'Someone else changed this assignment while you were editing it. Your changes are not saved; open it again to see theirs.',
      );
    }
    /*
     * THE STUDENTS' DATES MOVE IN THE SAME TRANSACTION. Moved after it, a
     * failure part-way left the class on new dates and some students on the
     * old, and the next save, changing nothing, wrote nothing to repair it;
     * more time given while the date moved was overwritten. Each record takes
     * `datesAfterClassMove`, and a student back in the class whose work the
     * new dates leave open has it again.
     */
    const datesMoved = fields.dueDate !== current.dueDate || fields.lateUntil !== current.lateUntil;
    const moving = current.status === 'posted' && datesMoved;
    const subs = moving ? await tx.get(db().collection(COLLECTIONS.submissions).where('courseworkId', '==', id)) : null;
    const enrolled = moving ? await enrolledIn(tx, current.courseId) : new Set<string>();
    // A SAVE THAT CHANGES NOTHING WRITES NOTHING: on a posted assignment
    // every student reads "Updated <date>", which would then be untrue.
    const differs = FIELD_NAMES.some((k) => canonical(fields[k]) !== canonical(current[k]));
    if (differs) {
      tx.update(cwRef(id), {
        ...fields,
        updatedAt: now,
        ...(current.status === 'posted' ? { editedAt: now } : {}),
      });
    }
    for (const s of subs?.docs ?? []) {
      const sub = s.data() as SubmissionDoc;
      const dates = datesAfterClassMove(sub, { dueDate: fields.dueDate, lateUntil: fields.lateUntil }) ?? sub;
      const back = !sub.active && enrolled.has(sub.studentUid) && returnsOnComingBack({ ...sub, ...dates }, todayIs);
      if (dates.dueDate !== sub.dueDate || dates.lateUntil !== sub.lateUntil || back) {
        tx.update(s.ref, { dueDate: dates.dueDate, lateUntil: dates.lateUntil, ...(back ? { active: true } : {}) });
      }
    }
    return current;
  });
  const changed = (Object.keys(fields) as (keyof CourseworkFields)[]).filter(
    (k) => JSON.stringify(fields[k]) !== JSON.stringify(cw[k]),
  );
  return {
    id,
    changed,
    before: { dueDate: cw.dueDate, lateUntil: cw.lateUntil },
    after: { dueDate: fields.dueDate, lateUntil: fields.lateUntil },
  };
}

export const updateCoursework = auditedCall('updateCoursework', async (req, audit) => {
  const d = (req.data ?? {}) as Record<string, unknown>;
  const id = idOf(d.courseworkId, 'courseworkId');
  const cw = await readCoursework(id);
  await requireCourseScope(req, cw.courseId);
  audit.courseId = cw.courseId;
  audit.targets = { courseworkId: id };
  const res = await updateCourseworkRecord(id, d);
  if (res.changed.includes('dueDate')) await notifyDueDateMoved(db(), id);
  audit.noop = res.changed.length === 0;
  // Worded, not the result spread in: the audit screen printed its nested maps as [object Object].
  const moved = (from: string | null, to: string | null) => `${from ?? 'no late work'} → ${to ?? 'no late work'}`;
  audit.detail = {
    changed: res.changed.join(', '),
    ...(res.changed.includes('dueDate') ? { dueDate: moved(res.before.dueDate, res.after.dueDate) } : {}),
    ...(res.changed.includes('lateUntil') ? { lateUntil: moved(res.before.lateUntil, res.after.lateUntil) } : {}),
  };
  return { id, changed: res.changed };
}, PUSH_SECRETS);

/**
 * Stop taking work before its dates: every student with nothing in has
 * missed it. Except a student whose dates are their own, given more time or
 * another try (decided 2026-10-14): a student promised Friday is not marked
 * missed on Tuesday, and hands in by their own date.
 *
 * ONE TRANSACTION, so a student given more time while the class is being
 * closed is either closed and then given it, or given it and left open, and
 * never given it and then closed. A transaction writes at most 500
 * documents, far more students than a class has.
 */
export async function closeCourseworkRecord(id: string) {
  return db().runTransaction(async (tx) => {
    const cw = await readCourseworkIn(tx, id);
    if (cw.status !== 'posted') throw new HttpsError('failed-precondition', 'Only a posted assignment can be closed.');
    if (cw.closedAt !== null) return { id, changed: false };
    const subs = await tx.get(db().collection(COLLECTIONS.submissions).where('courseworkId', '==', id));
    const now = Date.now();
    // Not `editedAt`: what the students read did not change, and the page says
    // the work is closed in its own words.
    tx.update(cwRef(id), { closedAt: now, updatedAt: now });
    for (const s of subs.docs) {
      if (!hasOwnDates(s.data() as SubmissionDoc)) tx.update(s.ref, { closedEarly: true });
    }
    return { id, changed: true };
  });
}

/**
 * Take work again (decided 2026-10-14): "Stop taking work" undone. The
 * assignment is open until its dates once more: a student the stop marked
 * missed goes back to what the dates make it, to do or past due, and a student
 * who joined the class while it was closed receives it as anyone joining by
 * the due date does. Anyone with dates of their own was never closed, and
 * keeps them. One transaction, as closing is.
 */
export async function reopenCourseworkRecord(id: string) {
  const todayIs = today();
  // As posting is: an archived course takes no work.
  if (!(await readCourse((await readCoursework(id)).courseId)).effectiveActive) {
    throw new HttpsError('failed-precondition', 'This course is archived.');
  }
  return db().runTransaction(async (tx) => {
    const cw = await readCourseworkIn(tx, id);
    if (cw.status !== 'posted') throw new HttpsError('failed-precondition', 'Only a posted assignment can be reopened.');
    if (cw.closedAt === null) return { id, changed: false, given: 0 };
    const open: CourseworkDoc = { ...cw, closedAt: null, updatedAt: Date.now() };
    const subs = await tx.get(db().collection(COLLECTIONS.submissions).where('courseworkId', '==', id));
    const enrolled = await enrolledIn(tx, cw.courseId);
    tx.update(cwRef(id), { closedAt: null, updatedAt: open.updatedAt });
    // A student who left and came back while it was stopped had their work
    // left off, since it was stopped; open again, it is theirs again.
    for (const s of subs.docs) {
      const sub = s.data() as SubmissionDoc;
      const back = !sub.active && enrolled.has(sub.studentUid) && returnsOnComingBack({ ...sub, closedEarly: false }, todayIs);
      if (sub.closedEarly || back) tx.update(s.ref, { closedEarly: false, ...(back ? { active: true } : {}) });
    }
    const has = new Set(subs.docs.map((s) => s.data().studentUid as string));
    const joined = receivesOnJoining(open, todayIs) ? [...enrolled].filter((uid) => !has.has(uid)) : [];
    for (const uid of joined) tx.set(subRef(uid, id), freshSubmission(id, open, uid));
    return { id, changed: true, given: joined.length };
  });
}

export const closeCoursework = auditedCall('closeCoursework', async (req, audit) => {
  const id = idOf((req.data as { courseworkId?: unknown })?.courseworkId, 'courseworkId');
  const cw = await readCoursework(id);
  await requireCourseScope(req, cw.courseId);
  audit.courseId = cw.courseId;
  audit.targets = { courseworkId: id };
  const res = await closeCourseworkRecord(id);
  audit.noop = !res.changed;
  return res;
});

export const reopenCoursework = auditedCall('reopenCoursework', async (req, audit) => {
  const id = idOf((req.data as { courseworkId?: unknown })?.courseworkId, 'courseworkId');
  const cw = await readCoursework(id);
  await requireCourseScope(req, cw.courseId);
  audit.courseId = cw.courseId;
  audit.targets = { courseworkId: id };
  const res = await reopenCourseworkRecord(id);
  audit.noop = !res.changed;
  if (res.given > 0) audit.detail = { given: res.given };
  return res;
});

// ---------------------------------------------------------------- delete --

/**
 * Whether any student has started this assignment: a draft, a hand-in, a
 * grade, or a teacher's mark on their work. Asked of the collections that
 * would hold it, not of the assignment's current shape — the same discipline
 * as `hasRecordingHistory`.
 */
const isStarted = (sub: SubmissionDoc) =>
  sub.state !== 'open' ||
  sub.notRequired !== null ||
  sub.moreTime !== null ||
  sub.attempts.length > 0 ||
  Object.keys(sub.files ?? {}).length > 0;

async function hasStudentWork(id: string): Promise<boolean> {
  const any = async (collection: string) =>
    !(await db().collection(collection).where('courseworkId', '==', id).limit(1).get()).empty;
  if ((await any(COLLECTIONS.drafts)) || (await any(COLLECTIONS.submissionEvents)) || (await any(COLLECTIONS.grades))) {
    return true;
  }
  const subs = await db().collection(COLLECTIONS.submissions).where('courseworkId', '==', id).get();
  return subs.docs.some((s) => isStarted(s.data() as SubmissionDoc));
}

async function hasStudentWorkIn(tx: FirebaseFirestore.Transaction, id: string): Promise<boolean> {
  const any = async (collection: string) =>
    !(await tx.get(db().collection(collection).where('courseworkId', '==', id).limit(1))).empty;
  if ((await any(COLLECTIONS.drafts)) || (await any(COLLECTIONS.submissionEvents)) || (await any(COLLECTIONS.grades))) {
    return true;
  }
  const subs = await tx.get(db().collection(COLLECTIONS.submissions).where('courseworkId', '==', id));
  return subs.docs.some((s) => isStarted(s.data() as SubmissionDoc));
}

function refuseManagerDelete(): never {
  throw new HttpsError(
    'permission-denied',
    'Students have started this assignment, so only an admin can delete it. Close it instead to keep the record.',
  );
}

/** One transaction: manager delete succeeds only while no student has started, and deletes nothing otherwise. */
async function deleteCourseworkAsManager(id: string, cw: CourseworkDoc) {
  if (await hasStudentWork(id)) refuseManagerDelete();
  const owned = new Map<string, AttachmentFile>();
  const clearQueued = async () => clearQueuedFiles([...owned.values()]);
  const clearOrphan = async (ref: FirebaseFirestore.DocumentReference) => {
    const files = await db().runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return [] as AttachmentFile[];
      const data = snap.data() as Partial<SubmissionDoc> & Partial<DraftDoc>;
      const found = new Map<string, AttachmentFile>();
      for (const f of [...(data.files ? Object.values(data.files) : []), ...(data.attempts ?? []).flatMap((a) => Object.values(a.files))]) {
        found.set(f.id, f);
      }
      tx.delete(ref);
      for (const f of found.values()) {
        tx.set(db().collection(COLLECTIONS.attachmentUploads).doc(f.id), queuedDeletionRecord(cw.courseId, f));
      }
      return [...found.values()];
    });
    for (const f of files) owned.set(f.id, f);
  };
  let finalFiles: AttachmentFile[] = [];
  const clear = await db().runTransaction(async (tx) => {
    finalFiles = [];
    const snap = await tx.get(cwRef(id));
    if (!snap.exists) return null;
    if (await hasStudentWorkIn(tx, id)) refuseManagerDelete();
    const openSubs = await tx.get(db().collection(COLLECTIONS.submissions).where('courseworkId', '==', id));
    const now = snap.data() as CourseworkDoc;
    finalFiles = Object.values(now.files ?? {});
    for (const s of openSubs.docs) tx.delete(s.ref);
    tx.delete(cwRef(id));
    return letGo(tx, now.courseId, finalFiles);
  });
  if (clear) await clear();
  // Any student document that slipped in alongside the commit is an orphan of
  // the assignment just removed; clean it without refusing after the fact.
  const lateSubs = await db().collection(COLLECTIONS.submissions).where('courseworkId', '==', id).get();
  for (const d of lateSubs.docs) await clearOrphan(d.ref);
  const lateDrafts = await db().collection(COLLECTIONS.drafts).where('courseworkId', '==', id).get();
  for (const d of lateDrafts.docs) await clearOrphan(d.ref);
  const lateNoFiles: FirebaseFirestore.QueryDocumentSnapshot[] = [];
  for (const collection of [COLLECTIONS.grades, COLLECTIONS.submissionEvents]) {
    const snap = await db().collection(collection).where('courseworkId', '==', id).get();
    lateNoFiles.push(...snap.docs);
  }
  await inBatches(lateNoFiles, (batch, d) => batch.delete(d.ref));
  await clearQueued();
  return { id, title: cw.title, files: owned.size + finalFiles.length };
}

/**
 * Delete an assignment and everything that hangs off it. A teacher may delete
 * one no student has started — posted by mistake, say. Once any student has,
 * only an admin may, because it destroys students' work; checked before
 * anything is touched, so a refused delete destroys nothing.
 *
 * The RECORDS go atomically with a cleanup record for every file, and the bytes
 * are then deleted or left for the daily sweep. Deleting the bytes first could
 * not keep its promise across more than one file: a store failure part-way left
 * the assignment and its students' work pointing at some files that were gone.
 */
export async function deleteCourseworkRecord(id: string, asAdmin: boolean) {
  const cw = await readCoursework(id);
  if (!asAdmin) return deleteCourseworkAsManager(id, cw);
  const owned = new Map<string, AttachmentFile>();
  const looseKeys = new Set<string>();
  const clearQueued = async () => clearQueuedFiles([...owned.values()]);
  /** Delete one student document in a transaction, queuing its current files in the same commit. */
  const takeStudentDoc = async (ref: FirebaseFirestore.DocumentReference) => {
    const files = await db().runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return [] as AttachmentFile[];
      const data = snap.data() as Partial<SubmissionDoc> & Partial<DraftDoc>;
      const found = new Map<string, AttachmentFile>();
      for (const f of [...(data.files ? Object.values(data.files) : []), ...(data.attempts ?? []).flatMap((a) => Object.values(a.files))]) {
        found.set(f.id, f);
      }
      tx.delete(ref);
      for (const f of found.values()) {
        tx.set(db().collection(COLLECTIONS.attachmentUploads).doc(f.id), queuedDeletionRecord(cw.courseId, f));
      }
      return [...found.values()];
    });
    for (const f of files) owned.set(f.id, f);
  };

  // SUBMISSIONS FIRST, each in its own transaction: a hand-in or file
  // confirmation racing this delete either commits before it (and the retry
  // sees and queues the new files) or is refused because the submission is
  // gone. Once every submission is gone no new draft can be made, so drafts
  // go next, the same way.
  const submissions = await db().collection(COLLECTIONS.submissions).where('courseworkId', '==', id).get();
  for (const d of submissions.docs) await takeStudentDoc(d.ref);
  const drafts = await db().collection(COLLECTIONS.drafts).where('courseworkId', '==', id).get();
  for (const d of drafts.docs) await takeStudentDoc(d.ref);
  // Grades and history hold no files; they go in batches.
  const noFiles: FirebaseFirestore.QueryDocumentSnapshot[] = [];
  for (const collection of [COLLECTIONS.grades, COLLECTIONS.submissionEvents]) {
    const snap = await db().collection(collection).where('courseworkId', '==', id).get();
    noFiles.push(...snap.docs);
  }
  await inBatches(noFiles, (batch, d) => batch.delete(d.ref));
  // A file still on its way keeps its record for the sweep: its link stays
  // good for half an hour, so its bytes can land after this.
  const uploads = await db().collection(COLLECTIONS.attachmentUploads).where('courseworkId', '==', id).get();
  for (const d of uploads.docs) {
    const up = d.data() as { storageKey?: string; held?: unknown };
    if (up.held || !up.storageKey) continue;
    looseKeys.add(up.storageKey);
  }
  // The assignment's own files, including one confirmed since they were read,
  // are queued in the same transaction that removes the assignment.
  let finalFiles: AttachmentFile[] = [];
  const clear = await db().runTransaction(async (tx) => {
    finalFiles = [];
    const snap = await tx.get(cwRef(id));
    if (!snap.exists) return null;
    const now = snap.data() as CourseworkDoc;
    finalFiles = Object.values(now.files ?? {});
    tx.delete(cwRef(id));
    return letGo(tx, now.courseId, finalFiles);
  });
  if (clear) await clear();
  // A post or class join that committed between the first read and the
  // transaction made a new submission: the coursework is gone now, so no more
  // can be made — clear any that landed meanwhile, queuing their files too.
  const lateSubmissions = await db().collection(COLLECTIONS.submissions).where('courseworkId', '==', id).get();
  for (const d of lateSubmissions.docs) await takeStudentDoc(d.ref);
  const lateDrafts = await db().collection(COLLECTIONS.drafts).where('courseworkId', '==', id).get();
  for (const d of lateDrafts.docs) await takeStudentDoc(d.ref);
  const lateNoFiles: FirebaseFirestore.QueryDocumentSnapshot[] = [];
  for (const collection of [COLLECTIONS.grades, COLLECTIONS.submissionEvents]) {
    const snap = await db().collection(collection).where('courseworkId', '==', id).get();
    lateNoFiles.push(...snap.docs);
  }
  await inBatches(lateNoFiles, (batch, d) => batch.delete(d.ref));
  await clearQueued();
  const handledKeys = new Set([...owned.values(), ...finalFiles].map((f) => f.storageKey));
  const loose = [...looseKeys].filter((key) => !handledKeys.has(key));
  for (const key of loose) {
    try {
      await deleteObject(key);
    } catch (e) {
      await reportError(e, { source: 'deleteCourseworkRecord' });
    }
  }
  return { id, title: cw.title, files: owned.size + finalFiles.length + loose.length };
}

export const deleteCoursework = auditedCall(
  'deleteCoursework',
  async (req, audit) => {
    const id = idOf((req.data as { courseworkId?: unknown })?.courseworkId, 'courseworkId');
    const cw = await readCoursework(id);
    await requireCourseScope(req, cw.courseId);
    audit.courseId = cw.courseId;
    audit.targets = { courseworkId: id };
    const res = await deleteCourseworkRecord(id, isAdminCaller(req));
    audit.detail = { title: res.title, files: res.files };
    return { id };
  },
  MEDIA_WRITE_SECRETS,
);

// ----------------------------------------------------- the student's side --

/** The student's own work, with everything a hand-in or take-back checks. */
async function myWork(tx: Transaction, uid: string, cwId: string) {
  const subSnap = await tx.get(subRef(uid, cwId));
  const sub = subSnap.data() as SubmissionDoc | undefined;
  if (!sub || !sub.active) throw new HttpsError('permission-denied', 'That assignment is not yours.');
  const course = (await tx.get(db().collection(COLLECTIONS.courses).doc(sub.courseId))).data() as CourseDoc;
  return { sub, courseOpen: course.effectiveActive };
}

const STATE_REFUSAL: Record<string, string> = {
  handedIn: 'This work is already handed in.',
  returned: 'This work has been returned.',
  missed: 'This assignment has closed. Ask your teacher if you need more time.',
  closed: 'This course has been archived, so nothing more can be handed in.',
  notRequired: 'This assignment is not required for you.',
};

/**
 * Hand in what the draft holds. The server checks the date — the phone's clock
 * plays no part — and records the moment, so late is judged from it.
 */
export async function handInWork(uid: string, cwId: string) {
  const todayIs = today();
  return db().runTransaction(async (tx) => {
    const { sub, courseOpen } = await myWork(tx, uid, cwId);
    const draft = (await tx.get(draftRef(uid, cwId))).data() as DraftDoc | undefined;
    const state = workState(sub, todayIs, courseOpen);
    if (!canHandIn(state)) throw new HttpsError('failed-precondition', STATE_REFUSAL[state] ?? 'This cannot be handed in.');
    // The answer as the reader will parse it: the editor's markdown, made
    // canonical, so a draft written by hand cannot store something else.
    const note = normalizeMarkdown(draft?.note ?? '').trim();
    const files = draft?.files ?? {};
    if (!note && Object.keys(files).length === 0) {
      throw new HttpsError('failed-precondition', 'Write an answer or add a file before handing in.');
    }
    const now = Date.now();
    const late = isLate(now, sub.dueDate, INSTITUTE_TIMEZONE);
    tx.update(subRef(uid, cwId), { state: 'handedIn', handedInAt: now, note, files });
    tx.delete(draftRef(uid, cwId));
    const event: SubmissionEventDoc = {
      studentUid: uid,
      courseworkId: cwId,
      courseId: sub.courseId,
      kind: 'handIn',
      attempt: sub.attempt,
      at: now,
      late,
    };
    tx.set(db().collection(COLLECTIONS.submissionEvents).doc(), event);
    return { handedInAt: now, late };
  });
}

export const handIn = reportedCall(async (req) => {
  const uid = requireStudent(req);
  return handInWork(uid, idOf((req.data as { courseworkId?: unknown })?.courseworkId, 'courseworkId'));
});

/** Why handed-in work cannot be taken back, in the words that are true of it. */
function takeBackRefusal(sub: SubmissionDoc, courseOpen: boolean): string {
  if (sub.state !== 'handedIn') return 'This work is not handed in.';
  if (sub.notRequired) return STATE_REFUSAL.notRequired;
  if (!courseOpen) return 'This course has been archived, so this work stays handed in.';
  if (sub.closedEarly) return 'Your teacher has stopped taking work on this assignment, so this stays handed in.';
  return 'The due date has passed, so this can no longer be taken back.';
}

/**
 * Take handed-in work back to change it: until the due date, while it has not
 * been returned, and while it could be handed in again (`canTakeBack`).
 */
export async function takeBackWork(uid: string, cwId: string) {
  const todayIs = today();
  return db().runTransaction(async (tx) => {
    const { sub, courseOpen } = await myWork(tx, uid, cwId);
    if (!canTakeBack(sub, todayIs, courseOpen)) {
      throw new HttpsError('failed-precondition', takeBackRefusal(sub, courseOpen));
    }
    const now = Date.now();
    const draft: DraftDoc = {
      studentUid: uid,
      courseworkId: cwId,
      courseId: sub.courseId,
      note: sub.note,
      files: sub.files,
      updatedAt: now,
    };
    tx.set(draftRef(uid, cwId), draft);
    tx.update(subRef(uid, cwId), { state: 'open', handedInAt: null, note: '', files: {} });
    // A grade being written was for the work taken back. Kept, the next
    // hand-in read as graded, and Return sent that grade and its feedback on
    // work nobody had read.
    tx.delete(gradeRef(uid, cwId));
    const event: SubmissionEventDoc = {
      studentUid: uid,
      courseworkId: cwId,
      courseId: sub.courseId,
      kind: 'takeBack',
      attempt: sub.attempt,
      at: now,
      late: false,
    };
    tx.set(db().collection(COLLECTIONS.submissionEvents).doc(), event);
    return { takenBackAt: now };
  });
}

export const takeBack = reportedCall(async (req) => {
  const uid = requireStudent(req);
  return takeBackWork(uid, idOf((req.data as { courseworkId?: unknown })?.courseworkId, 'courseworkId'));
});

// ------------------------------------------------------- grade and return --

/** Why a grade was not saved: the work is no longer as it was when it was graded. */
const STATE_MOVED: Record<SubmissionState, string> = {
  open: 'The student took this work back to change it. Grade it when it is handed in again.',
  handedIn: 'The student has just handed this work in. Read it before grading it.',
  returned: 'This work has just been returned. Open it again to change the grade.',
};

function validateGrade(v: unknown, grading: CourseworkGrading): Grade | null {
  if (v === null) return null;
  const g = v as Grade;
  if (typeof g !== 'object' || !gradeFits(g, grading)) {
    throw new HttpsError(
      'invalid-argument',
      grading.kind === 'points'
        ? `A grade is a number from 0 to ${grading.outOf}, in halves at most.`
        : 'A grade is satisfactory or needs work.',
    );
  }
  return 'points' in g ? { points: g.points } : { scale: g.scale };
}

interface StudentWorkInput {
  courseworkId: string;
  studentUid: string;
}

function studentWorkInput(d: Record<string, unknown>): StudentWorkInput {
  return { courseworkId: idOf(d.courseworkId, 'courseworkId'), studentUid: idOf(d.studentUid, 'studentUid') };
}

async function readSubmission(tx: Transaction, uid: string, cwId: string): Promise<SubmissionDoc> {
  const sub = (await tx.get(subRef(uid, cwId))).data() as SubmissionDoc | undefined;
  if (!sub) throw new HttpsError('not-found', 'That student does not have this assignment.');
  return sub;
}

/**
 * Save a grade and feedback. Until the work is returned this is a draft only
 * staff see. On returned work it changes what the student sees at once, and
 * the change is recorded; a changed GRADE is a new return, so the student is
 * told (`seq` moves on). A returned grade can be changed, never taken away,
 * and a save that changes nothing the student has is no change at all. Work
 * done on paper can be graded with nothing handed in.
 */
export async function saveGradeRecord(
  staffUid: string,
  input: StudentWorkInput & { grade: unknown; feedback: unknown; onState?: SubmissionState },
) {
  const cw = await readCoursework(input.courseworkId);
  const grade = validateGrade(input.grade, cw.grading);
  const feedback = str(input.feedback ?? '', 'Feedback', MAX_FEEDBACK, { required: false });
  return db().runTransaction(async (tx) => {
    const sub = await readSubmission(tx, input.studentUid, input.courseworkId);
    if (sub.notRequired) throw new HttpsError('failed-precondition', 'This work is marked not required.');
    // GRADED AS IT WAS ON SCREEN. A grade typed on handed-in work and saved a
    // moment after the student took it back was stored as work done on paper,
    // and returning it closed the student's open work under that grade.
    if (input.onState && sub.state !== input.onState) throw new HttpsError('failed-precondition', STATE_MOVED[sub.state]);
    if (sub.state === 'returned' && sub.returned) {
      if (grade === null && sub.returned.grade !== null) {
        throw new HttpsError('failed-precondition', 'A returned grade can be changed, but it cannot be removed.');
      }
      if (JSON.stringify(sub.returned.grade) === JSON.stringify(grade) && sub.returned.feedback === feedback) {
        return { returnedChanged: false, before: sub.returned.grade, after: grade };
      }
    }
    const doc: GradeDoc = {
      studentUid: input.studentUid,
      courseworkId: input.courseworkId,
      courseId: cw.courseId,
      grade,
      feedback,
      gradedBy: staffUid,
      gradedAt: Date.now(),
      withoutHandIn: sub.state === 'open',
    };
    tx.set(gradeRef(input.studentUid, input.courseworkId), doc);
    if (sub.state !== 'returned' || !sub.returned) return { returnedChanged: false, before: null, after: grade };
    const gradeChanged = JSON.stringify(sub.returned.grade) !== JSON.stringify(grade);
    tx.update(subRef(input.studentUid, input.courseworkId), {
      returned: { ...sub.returned, grade, feedback, ...(gradeChanged ? { seq: sub.returned.seq + 1, at: Date.now() } : {}) },
    });
    return { returnedChanged: true, before: sub.returned.grade, after: grade };
  });
}

export const saveGrade = auditedCall('saveGrade', async (req, audit) => {
  const d = (req.data ?? {}) as Record<string, unknown>;
  const input = studentWorkInput(d);
  const cw = await readCoursework(input.courseworkId);
  const uid = await requireCourseScope(req, cw.courseId);
  audit.courseId = cw.courseId;
  audit.targets = { courseworkId: input.courseworkId, studentUid: input.studentUid };
  const onState = d.onState === undefined ? undefined : SUBMISSION_STATES.find((s) => s === d.onState);
  if (d.onState !== undefined && !onState) throw new HttpsError('invalid-argument', 'onState is not a state of work.');
  const res = await saveGradeRecord(uid, { ...input, grade: d.grade, feedback: d.feedback, onState });
  // A changed GRADE on returned work is a new return: the student is told.
  if (res.returnedChanged && JSON.stringify(res.before) !== JSON.stringify(res.after)) {
    await notifyReturned(db(), input.courseworkId, [input.studentUid]);
  }
  // A draft grade changes constantly while a teacher works; only a change to
  // one the student has is a record.
  audit.noop = !res.returnedChanged;
  const worded = (g: Grade | null) => (g ? gradeText(g, cw.grading) : 'none');
  audit.detail = { grade: `${worded(res.before)} → ${worded(res.after)}` };
  return { saved: true };
}, PUSH_SECRETS);

/**
 * Give graded work back. Each student named must have a saved grade, unless
 * the teacher is asking for another try, which may come with feedback alone.
 *
 * ANOTHER TRY keeps this attempt — the work, the grade, the feedback — in
 * `attempts`, and opens the work again with a new date. The grade being
 * written for the next attempt starts empty.
 */
export async function returnWorkRecord(
  cwId: string,
  studentUids: string[],
  retry: { dueDate: string; lateUntil: string | null } | null,
) {
  /*
   * ONE STUDENT'S REFUSAL STOPS NOBODY ELSE'S RETURN. A student who took their
   * work back while Return all was being confirmed made the call fail after
   * the students before them were returned: those returns were never audited,
   * the students never told, and the teacher saw an error over work that had
   * gone back. Each refusal is now collected and reported beside the returns;
   * only when nothing at all was returned is the call refused.
   */
  /*
   * ANOTHER TRY IS NO LESS THAN THE CLASS HAS. A student who handed in early
   * was asked for another try by a week from today with no late work: weeks
   * less than every classmate, for having been early. Its dates may not end
   * before the class's, as more time's may not.
   */
  if (retry) {
    const cw = await readCoursework(cwId);
    if (endsSooner(retry, cw)) {
      throw new HttpsError(
        'invalid-argument',
        `Another try cannot end before the class's dates: due ${cw.dueDate}${cw.lateUntil ? `, late work until ${cw.lateUntil}` : ''}.`,
      );
    }
  }
  const results: { studentUid: string; grade: Grade | null }[] = [];
  const refused: { studentUid: string; reason: string }[] = [];
  for (const studentUid of studentUids) {
    const res = await db().runTransaction(async (tx) => {
      const sub = await readSubmission(tx, studentUid, cwId);
      const graded = (await tx.get(gradeRef(studentUid, cwId))).data() as GradeDoc | undefined;
      if (sub.notRequired) throw new HttpsError('failed-precondition', 'This work is marked not required.');
      /*
       * ALREADY BACK IS DONE, not an error. Two teachers on one class can
       * return the same work a moment apart, and a refusal here stopped the
       * rest of a "return all graded" partway, behind an error over returns
       * that had worked. Another try is different: it acts on returned work
       * and is refused below if there is nothing to act on.
       */
      if (sub.state === 'returned' && !retry) return null;
      if (sub.state === 'returned') throw new HttpsError('failed-precondition', 'This work has already been returned.');
      // A grade, not just a grades document: feedback written first leaves one with none.
      if ((!graded || graded.grade === null) && !retry) throw new HttpsError('failed-precondition', 'Grade the work before returning it.');
      // Graded on paper before this was handed in: that grade is not of this work.
      if (sub.state === 'handedIn' && graded?.withoutHandIn && !retry) {
        throw new HttpsError('failed-precondition', 'This was graded on paper before it was handed in. Grade what was handed in, then return it.');
      }
      if (sub.state === 'open' && !graded?.withoutHandIn) {
        throw new HttpsError('failed-precondition', 'Nothing has been handed in to return.');
      }
      const returned = {
        grade: graded?.grade ?? null,
        feedback: graded?.feedback ?? '',
        at: Date.now(),
        seq: (sub.returned?.seq ?? 0) + 1,
        retry: retry !== null,
      };
      if (retry) {
        tx.update(subRef(studentUid, cwId), {
          state: 'open',
          attempt: sub.attempt + 1,
          attempts: FieldValue.arrayUnion({
            attempt: sub.attempt,
            note: sub.note,
            files: sub.files,
            handedInAt: sub.handedInAt,
            returned,
          }),
          note: '',
          files: {},
          handedInAt: null,
          returned,
          dueDate: retry.dueDate,
          lateUntil: retry.lateUntil,
          // Another try is open to hand-ins on its own date, as more time is,
          // even if the class has stopped taking work: else it began Missed.
          closedEarly: false,
        });
        if (graded) tx.delete(gradeRef(studentUid, cwId));
      } else {
        tx.update(subRef(studentUid, cwId), { state: 'returned', returned });
      }
      return { studentUid, grade: returned.grade };
    }).catch((e: unknown) => {
      if (!(e instanceof HttpsError)) throw e;
      refused.push({ studentUid, reason: e.message });
      return null;
    });
    if (res) results.push(res);
  }
  if (results.length === 0 && refused.length > 0) throw new HttpsError('failed-precondition', refused[0].reason);
  return { returned: results, refused };
}

export const returnWork = auditedCall('returnWork', async (req, audit) => {
  const d = (req.data ?? {}) as Record<string, unknown>;
  const cwId = idOf(d.courseworkId, 'courseworkId');
  const uids = d.studentUids;
  if (!Array.isArray(uids) || uids.length === 0 || uids.length > 500 || !uids.every((u) => typeof u === 'string' && u)) {
    throw new HttpsError('invalid-argument', 'studentUids must name the students to return work to.');
  }
  const cw = await readCoursework(cwId);
  await requireCourseScope(req, cw.courseId);
  const retry =
    d.retry === undefined || d.retry === null
      ? null
      : validateDates(d.retry as { dueDate: unknown; lateUntil: unknown }, today());
  audit.courseId = cw.courseId;
  audit.targets = { courseworkId: cwId };
  const res = await returnWorkRecord(cwId, uids as string[], retry);
  await notifyReturned(db(), cwId, res.returned.map((r) => r.studentUid));
  audit.noop = res.returned.length === 0;
  audit.detail = {
    // A list of uids, which the audit screen names; the grades beside them in the same order.
    returned: res.returned.map((r) => r.studentUid),
    grades: res.returned.map((r) => (r.grade ? gradeText(r.grade, cw.grading) : 'none')).join(', '),
    retry: retry !== null,
  };
  return { returned: res.returned.length, refused: res.refused };
}, PUSH_SECRETS);

/**
 * A later date for one student, before or after theirs has passed, with a
 * reason they see. MORE TIME IS MORE: never a due date before the class's,
 * and, for work not in yet, never a last day before the class's last day for
 * late work, so a teacher's slip cannot leave a student less time than their
 * classmates. Work already in may close sooner: more time there is how late
 * work is forgiven, and nothing is left to hand in.
 */
export async function giveMoreTimeRecord(staffUid: string, input: StudentWorkInput & { dates: { dueDate: string; lateUntil: string | null }; reason: string }) {
  const cw = await readCoursework(input.courseworkId);
  return db().runTransaction(async (tx) => {
    const sub = await readSubmission(tx, input.studentUid, input.courseworkId);
    if (sub.state === 'returned') throw new HttpsError('failed-precondition', 'This work has been returned.');
    if (input.dates.dueDate < cw.dueDate || (sub.state === 'open' && closesOn(input.dates) < closesOn(cw))) {
      throw new HttpsError(
        'invalid-argument',
        `More time cannot end before the class's dates: due ${cw.dueDate}${cw.lateUntil ? `, late work until ${cw.lateUntil}` : ''}.`,
      );
    }
    // Nor before the student's own, for work not in yet: given until later
    // already, a second "more time" from the class's date was less.
    if (sub.state === 'open' && hasOwnDates(sub) && endsSooner(input.dates, sub)) {
      throw new HttpsError(
        'invalid-argument',
        `That is less time than they have now: due ${sub.dueDate}${sub.lateUntil ? `, late work until ${sub.lateUntil}` : ''}.`,
      );
    }
    tx.update(subRef(input.studentUid, input.courseworkId), {
      ...input.dates,
      closedEarly: false,
      moreTime: { reason: input.reason, by: staffUid, at: Date.now() },
    });
    return { before: { dueDate: sub.dueDate, lateUntil: sub.lateUntil } };
  });
}

export const giveMoreTime = auditedCall('giveMoreTime', async (req, audit) => {
  const d = (req.data ?? {}) as Record<string, unknown>;
  const input = studentWorkInput(d);
  const cw = await readCoursework(input.courseworkId);
  const uid = await requireCourseScope(req, cw.courseId);
  const dates = validateDates({ dueDate: d.dueDate, lateUntil: d.lateUntil ?? null }, today());
  const reason = str(d.reason, 'A reason', MAX_REASON);
  audit.courseId = cw.courseId;
  audit.targets = { courseworkId: input.courseworkId, studentUid: input.studentUid };
  const res = await giveMoreTimeRecord(uid, { ...input, dates, reason });
  audit.detail = { ...dates, reason, beforeDueDate: res.before.dueDate };
  return { saved: true };
});

/** Let one student off one assignment, with a reason they see; `null` undoes it. */
export async function setNotRequiredRecord(staffUid: string, input: StudentWorkInput & { reason: string | null }) {
  return db().runTransaction(async (tx) => {
    const sub = await readSubmission(tx, input.studentUid, input.courseworkId);
    if (sub.state === 'returned') throw new HttpsError('failed-precondition', 'This work has been returned.');
    tx.update(subRef(input.studentUid, input.courseworkId), {
      notRequired: input.reason === null ? null : { reason: input.reason, by: staffUid, at: Date.now() },
    });
    return { changed: (sub.notRequired?.reason ?? null) !== input.reason };
  });
}

export const setNotRequired = auditedCall('setNotRequired', async (req, audit) => {
  const d = (req.data ?? {}) as Record<string, unknown>;
  const input = studentWorkInput(d);
  const cw = await readCoursework(input.courseworkId);
  const uid = await requireCourseScope(req, cw.courseId);
  const reason = d.reason === null ? null : str(d.reason, 'A reason', MAX_REASON);
  audit.courseId = cw.courseId;
  audit.targets = { courseworkId: input.courseworkId, studentUid: input.studentUid };
  const res = await setNotRequiredRecord(uid, { ...input, reason });
  audit.noop = !res.changed;
  audit.detail = { notRequired: reason !== null, ...(reason ? { reason } : {}) };
  return { saved: true };
});
