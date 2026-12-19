import { HttpsError, type CallableRequest } from 'firebase-functions/v2/https';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import {
  COLLECTIONS,
  INSTITUTE_TIMEZONE,
  isCalendarDate,
  todayInZone,
  type AttendanceStatus,
  type CourseDoc,
  type EnrollmentDoc,
  type SessionDoc,
} from '@sabeel/shared';
import { auditedCall, type AuditContext } from './audited';
import { requireCourseScope } from './guards';
import { reconcileAttendanceRecords } from './attendanceMirror';
import { reportError } from './sentry';

const ATTENDANCE: AttendanceStatus[] = ['present', 'absent', 'excused'];

/**
 * A session's due date is the day the excused lose access, so it is required:
 * a blank one would mean permanent access, the most permissive setting reachable
 * by leaving a field alone.
 */
function validateDueDateShape(value: unknown): string {
  if (typeof value !== 'string' || !isCalendarDate(value)) {
    throw new HttpsError('invalid-argument', 'A due date is required, as YYYY-MM-DD.');
  }
  return value;
}

/**
 * A deadline may only BECOME past by the passage of time — which is how a
 * recording closes — but nothing may WRITE one that has already gone, because
 * that is an obligation born unfulfillable.
 *
 * `today` is a parameter rather than a hidden `Date.now()` so the validators
 * stay pure and testable at the day boundary, same discipline as `@sabeel/shared`.
 */
function validateDueDate(value: unknown, today: string): string {
  const dueDate = validateDueDateShape(value);
  if (dueDate < today) {
    throw new HttpsError('invalid-argument', 'A due date cannot be in the past.');
  }
  return dueDate;
}

/**
 * The same rule for an EDIT, which needs the stored value to apply it.
 *
 * The session editor sends all four fields on every save, so an unchanged
 * deadline arrives on the wire exactly like a new one. Judging the payload alone
 * would make a session whose date has passed uneditable in every other respect —
 * a typo in the title could only be fixed by also moving the deadline forward,
 * silently reopening access for everyone excused. Only a MOVE into the past is
 * refused; resending what is already stored is a no-op.
 */
export function validateDueDateChange(next: string, current: string, today: string): void {
  if (next !== current && next < today) {
    throw new HttpsError('invalid-argument', 'A due date cannot be in the past.');
  }
}

// ---------------------------------------------------------------- create --

export interface CreateSessionInput {
  courseId: string;
  date: string;
  title: string;
  dueDate: string;
  notes: string;
}

/** A session's title, the same on create and on edit: a pasted page is not a title. */
function sessionTitle(v: unknown, empty: string): string {
  const title = typeof v === 'string' ? v.trim() : '';
  if (!title) throw new HttpsError('invalid-argument', empty);
  if (title.length > 200) throw new HttpsError('invalid-argument', 'That title is too long.');
  return title;
}

/** A session's notes, which students read beside the recording. */
function sessionNotes(v: unknown): string {
  if (typeof v !== 'string') throw new HttpsError('invalid-argument', 'notes must be text.');
  if (v.length > 5000) throw new HttpsError('invalid-argument', 'Those notes are too long (5,000 characters at most).');
  return v;
}

export function validateCreateSession(
  data: unknown,
  today: string = todayInZone(INSTITUTE_TIMEZONE),
): CreateSessionInput {
  const d = data as Partial<CreateSessionInput> | null;
  if (typeof d?.courseId !== 'string' || !d.courseId) {
    throw new HttpsError('invalid-argument', 'courseId is required.');
  }
  if (typeof d.date !== 'string' || !isCalendarDate(d.date)) {
    throw new HttpsError('invalid-argument', 'date must be YYYY-MM-DD.');
  }
  const title = sessionTitle(d.title, 'A title is required.');
  const dueDate = validateDueDate(d.dueDate, today);
  const notes = d.notes === undefined ? '' : sessionNotes(d.notes);
  return { courseId: d.courseId, date: d.date, title, dueDate, notes };
}

export async function createSessionRecord(callerUid: string, input: CreateSessionInput) {
  const db = getFirestore();
  const ref = db.collection(COLLECTIONS.sessions).doc();
  // One transaction with the class: a session never outlives a class deleted
  // as it was being made.
  await db.runTransaction(async (tx) => {
    const courseSnap = await tx.get(db.collection(COLLECTIONS.courses).doc(input.courseId));
    if (!courseSnap.exists) throw new HttpsError('not-found', 'No such course.');
    const doc: SessionDoc = {
      courseId: input.courseId,
      cohortId: (courseSnap.data() as CourseDoc).cohortId,
      date: input.date,
      title: input.title,
      dueDate: input.dueDate,
      notes: input.notes,
      recordingId: null,
      attendance: {},
      attendanceSubmittedAt: null,
      notRecorded: false,
      createdAt: Date.now(),
      createdBy: callerUid,
      updatedAt: Date.now(),
    };
    tx.set(ref, doc);
  });
  return { id: ref.id };
}

export const createSession = auditedCall('createSession', async (req, audit) => {
  const input = validateCreateSession(req.data);
  const uid = await requireCourseScope(req, input.courseId);
  audit.courseId = input.courseId;
  const res = await createSessionRecord(uid, input);
  audit.targets = { sessionId: res.id };
  return res;
});

// ---------------------------------------------------------------- update --

export interface UpdateSessionInput {
  sessionId: string;
  date?: string;
  title?: string;
  dueDate?: string;
  notes?: string;
  /** "This class was not recorded" — see the field's note in `@sabeel/shared`. */
  notRecorded?: boolean;
}

/**
 * Shape only. The past-date rule needs the STORED due date to tell an edit from
 * a resend, so it lives in the callable as `validateDueDateChange`.
 */
export function validateUpdateSession(data: unknown): UpdateSessionInput {
  const d = data as Partial<UpdateSessionInput> | null;
  if (typeof d?.sessionId !== 'string' || !d.sessionId) {
    throw new HttpsError('invalid-argument', 'sessionId is required.');
  }
  const out: UpdateSessionInput = { sessionId: d.sessionId };
  if (d.date !== undefined) {
    if (typeof d.date !== 'string' || !isCalendarDate(d.date)) {
      throw new HttpsError('invalid-argument', 'date must be YYYY-MM-DD.');
    }
    out.date = d.date;
  }
  if (d.title !== undefined) out.title = sessionTitle(d.title, 'A title cannot be empty.');
  if (d.dueDate !== undefined) {
    out.dueDate = validateDueDateShape(d.dueDate);
  }
  if (d.notes !== undefined) out.notes = sessionNotes(d.notes);
  if (d.notRecorded !== undefined) {
    // Not truthiness: a string 'false' arriving from a hand-built call would set
    // the flag it names the opposite of, and silence a class for the term.
    if (typeof d.notRecorded !== 'boolean') {
      throw new HttpsError('invalid-argument', 'notRecorded must be a boolean.');
    }
    out.notRecorded = d.notRecorded;
  }
  if (Object.keys(out).length === 1) throw new HttpsError('invalid-argument', 'Nothing to change.');
  return out;
}

export const updateSession = auditedCall('updateSession', async (req, audit) => {
  const input = validateUpdateSession(req.data);
  const db = getFirestore();
  const ref = db.collection(COLLECTIONS.sessions).doc(input.sessionId);
  const snap = await ref.get();
  if (!snap.exists) throw new HttpsError('not-found', 'No such session.');
  // The course never changes, so the scope check reads once, outside the
  // transaction; everything the write depends on is re-read inside it.
  const courseId = (snap.data() as SessionDoc).courseId;
  await requireCourseScope(req, courseId);
  audit.courseId = courseId;
  const { sessionId: _id, ...fields } = input;
  // Named in the audit, unlike a title or a note: this one stops the work queue
  // and the morning reminder, so "why did we never chase that class?" has an
  // answer with a person and a time on it.
  // The due date too: moving it is the documented way to reopen a closed
  // recording, so the log should carry the date the class was given.
  audit.detail = { notRecorded: input.notRecorded, dueDate: input.dueDate, date: input.date };
  /*
   * ONE TRANSACTION, holding the session as read. The checks below are about
   * the STORED session — its due date, whether it has a recording — and a
   * read-then-write let `createRecordingDraft` link a recording between the
   * two, so "this class was not recorded" landed on a session that had just
   * acquired one: the very document the two refusals exist to make impossible.
   * The recording's student-facing copy is written in the same transaction,
   * for the reason it was in one batch before: written one after the other, a
   * failure between them left the title, notes or date stale on the recording
   * with nothing to repair it.
   */
  await db.runTransaction(async (tx) => {
    const fresh = await tx.get(ref);
    if (!fresh.exists) throw new HttpsError('not-found', 'No such session.');
    const session = fresh.data() as SessionDoc;
    if (input.dueDate !== undefined) {
      // Moving the deadline FORWARD is the documented way to reopen a session
      // that has closed, so this is the recovery valve as well as a validator.
      validateDueDateChange(input.dueDate, session.dueDate, todayInZone(INSTITUTE_TIMEZONE));
    }
    // The other half of `createRecordingDraft`'s refusal: a session with a
    // recording was recorded, and marking it otherwise would hide that
    // recording from the work queue.
    if (input.notRecorded && session.recordingId) {
      throw new HttpsError('failed-precondition', 'This session has a recording.');
    }
    // A dueDate edit re-flows to obligations via the onSessionWritten trigger.
    tx.update(ref, { ...fields, updatedAt: Date.now() });
    if (session.recordingId) {
      const denorm: Record<string, unknown> = {};
      if (fields.title !== undefined) denorm.title = fields.title;
      if (fields.notes !== undefined) denorm.notes = fields.notes;
      if (fields.date !== undefined) denorm.date = fields.date;
      if (Object.keys(denorm).length > 0) {
        tx.update(db.collection(COLLECTIONS.recordings).doc(session.recordingId), {
          ...denorm,
          updatedAt: Date.now(),
        });
      }
    }
  });
  return { sessionId: input.sessionId };
});

// ------------------------------------------------------------- attendance --

/**
 * Does this submission excuse anyone who is not already excused?
 *
 * The distinction the past-due guard turns on, and the reason it is a comparison
 * rather than a scan. The attendance screen rebuilds the WHOLE map for every
 * active roster member on every submit, so a session that excused five students
 * resends all five excusals when staff correct a sixth student to present.
 * Looking only at the payload would read that as five new excusals and refuse
 * the correction, leaving the attendance of every closed session permanently
 * uncorrectable.
 */
export function addsExcusal(
  submitted: Record<string, unknown>,
  stored: Record<string, AttendanceStatus>,
): boolean {
  return Object.entries(submitted).some(
    ([studentUid, status]) => status === 'excused' && stored[studentUid] !== 'excused',
  );
}

/**
 * Submit attendance for a session (the explicit-submit step).
 *
 * Filtered to the ACTIVE roster so the snapshot only contains real, current
 * members — a student enrolled after this is simply absent from the map and
 * never granted anything (accountability starts at enrollment). Setting
 * `attendanceSubmittedAt` is what unlocks the grant; the onSessionWritten
 * trigger then reconciles the excused → obligations, and projects everyone's
 * mark onto their own attendanceRecords row.
 *
 * Refuses to NEWLY excuse anyone once the due date has passed: an excused mark
 * is the access grant, and granting access that expired yesterday produces a
 * recording nobody can open and a ledger row nobody can clear. Measured against
 * the stored attendance, not the payload, because the screen rebuilds the whole
 * map on every submit — judging the payload alone would freeze the attendance of
 * every closed session that excused anybody. Correcting an old session still
 * works in every direction except adding a new excusal; to do that, move the
 * session's due date first.
 */
/**
 * Record a register: validate it, authorize it, and merge it into the session.
 *
 * SEPARATED FROM THE WRAPPER so a test can drive the whole of it, which is the
 * only way to assert what it promises — that submitting a correction records
 * the correction and destroys nothing else. Same reasoning as every other core
 * in this file.
 */
export async function applySubmitAttendance(
  req: CallableRequest,
  audit: AuditContext,
): Promise<{ sessionId: string; marked: number }> {
  const d = req.data as { sessionId?: unknown; attendance?: unknown };
  if (typeof d?.sessionId !== 'string' || !d.sessionId) {
    throw new HttpsError('invalid-argument', 'sessionId is required.');
  }
  if (typeof d.attendance !== 'object' || d.attendance === null || Array.isArray(d.attendance)) {
    throw new HttpsError('invalid-argument', 'attendance must be a { uid: status } map.');
  }
  const raw = d.attendance as Record<string, unknown>;
  for (const [, status] of Object.entries(raw)) {
    if (!ATTENDANCE.includes(status as AttendanceStatus)) {
      throw new HttpsError('invalid-argument', 'attendance values must be present/absent/excused.');
    }
  }

  const sessionId = d.sessionId;
  const db = getFirestore();
  const ref = db.collection(COLLECTIONS.sessions).doc(sessionId);
  const snap = await ref.get();
  if (!snap.exists) throw new HttpsError('not-found', 'No such session.');
  const session0 = snap.data() as SessionDoc;
  const uid = await requireCourseScope(req, session0.courseId);
  audit.courseId = session0.courseId;
  audit.targets = { sessionId };

  /*
   * THE MERGE AND ITS WRITE READ AND WRITE IN ONE TRANSACTION. Two colleagues
   * submitting corrections at once each read the stored map outside a
   * transaction; the second's whole-map update then silently lost the first's
   * marks. Re-reading the session and the active roster inside the
   * transaction makes one submission wait for the other, and the
   * past-due excusal check is made against the map it is actually merging into.
   *
   * THE ROSTER FILTERS WHAT IS BEING SUBMITTED. It does not delete what was
   * recorded before: the payload OVERLAYS the stored map, every mark already
   * there stands unless the submission names that student, and it may name only
   * the active roster. Taking marks away is `clearAttendance`.
   */
  return db.runTransaction(async (tx) => {
    const currentSnap = await tx.get(ref);
    if (!currentSnap.exists) throw new HttpsError('not-found', 'No such session.');
    const session = currentSnap.data() as SessionDoc;
    // A class being deleted loses its record first and its sessions after; a
    // register taken in between would hold that deletion up for good.
    if (!(await tx.get(db.collection(COLLECTIONS.courses).doc(session.courseId))).exists) {
      throw new HttpsError('not-found', 'This class has been deleted.');
    }
    const rosterSnap = await tx.get(
      db
        .collection(COLLECTIONS.enrollments)
        .where('courseId', '==', session.courseId)
        .where('active', '==', true),
    );
    const roster = new Set(rosterSnap.docs.map((e) => (e.data() as EnrollmentDoc).studentUid));
    const submitted: Record<string, AttendanceStatus> = {};
    for (const [studentUid, status] of Object.entries(raw)) {
      if (roster.has(studentUid)) submitted[studentUid] = status as AttendanceStatus;
    }
    // Checked on the marks that will actually be applied: a non-roster
    // excusal in the payload is dropped, not a new mark to refuse after the
    // deadline.
    if (addsExcusal(submitted, session.attendance) && session.dueDate < todayInZone(INSTITUTE_TIMEZONE)) {
      throw new HttpsError(
        'failed-precondition',
        "This session's due date has passed. Move it before excusing anyone new.",
      );
    }
    const attendance: Record<string, AttendanceStatus> = { ...session.attendance, ...submitted };
    const now = Date.now();
    tx.update(ref, {
      attendance,
      attendanceSubmittedAt: now,
      attendanceSubmittedBy: uid,
      updatedAt: now,
    });
    /*
     * WHAT THE PERSON JUST MARKED, not the size of the stored map. The screen says
     * "Attendance submitted for N students" over a list of the current roster, and
     * the merged map also holds marks for anybody who has left the class since —
     * so counting it reported thirteen over a register of ten.
     */
    return { sessionId, marked: Object.keys(submitted).length };
  });
}

export const submitAttendance = auditedCall('submitAttendance', (req, audit) =>
  applySubmitAttendance(req, audit),
);

// ----------------------------------------------------------- clear/delete --

/**
 * Take a session's attendance back to "not taken": for a register submitted on
 * the wrong session, or for a class that never met. Only while the session has
 * NO recording: with one, the marks decide who may play it and what the ledger
 * asks of them, and correcting a mark is the way to change that.
 *
 * NOTHING IS LOST: every mark goes into the history entry, by name. The
 * caller names the submission it saw (`submittedAt`), so a colleague's later
 * correction is refused, never cleared unseen.
 */
async function applyClearAttendance(sessionId: string, submittedAt: number) {
  const db = getFirestore();
  const ref = db.collection(COLLECTIONS.sessions).doc(sessionId);
  const cleared = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new HttpsError('not-found', 'No such session.');
    const session = snap.data() as SessionDoc;
    if (session.recordingId) {
      throw new HttpsError('failed-precondition', 'This session has a recording, so its attendance stands. Correct a mark instead.');
    }
    if (session.attendanceSubmittedAt === null) throw new HttpsError('failed-precondition', 'Attendance has not been taken for this session.');
    if (session.attendanceSubmittedAt !== submittedAt) {
      throw new HttpsError('failed-precondition', 'Someone changed this attendance since you opened it. Look at it again before clearing it.');
    }
    tx.update(ref, {
      attendance: {},
      attendanceSubmittedAt: null,
      attendanceSubmittedBy: FieldValue.delete(),
      updatedAt: Date.now(),
    });
    return session;
  });
  // HERE and not only in `onSessionWritten`, for the reason `deleteSession` gives.
  // A failed projection cleanup must not lose the history this call returned
  // (the clear has already committed and a retry would say nothing was taken):
  // it is reported, and the retried session trigger finishes the rows.
  try {
    await reconcileAttendanceRecords(db, sessionId);
  } catch (e) {
    await reportError(e, { source: 'clearAttendance:attendanceRecords' });
  }
  const who = (status: AttendanceStatus) => Object.keys(cleared.attendance).filter((uid) => cleared.attendance[uid] === status);
  return { wasPresent: who('present'), wasAbsent: who('absent'), wasExcused: who('excused') };
}

/** The session a request names, and the class whose teachers may act on it. */
async function sessionOf(req: CallableRequest, audit: AuditContext): Promise<{ sessionId: string; courseId: string }> {
  const sessionId = (req.data as { sessionId?: unknown } | null)?.sessionId;
  if (typeof sessionId !== 'string' || !sessionId) throw new HttpsError('invalid-argument', 'sessionId is required.');
  const snap = await getFirestore().collection(COLLECTIONS.sessions).doc(sessionId).get();
  if (!snap.exists) throw new HttpsError('not-found', 'No such session.');
  const { courseId } = snap.data() as SessionDoc;
  audit.courseId = courseId;
  audit.targets = { sessionId };
  return { sessionId, courseId };
}

export const clearAttendance = auditedCall('clearAttendance', async (req, audit) => {
  const { sessionId, courseId } = await sessionOf(req, audit);
  await requireCourseScope(req, courseId);
  const { submittedAt } = req.data as { submittedAt?: unknown };
  if (typeof submittedAt !== 'number') throw new HttpsError('invalid-argument', 'submittedAt is required.');
  const was = await applyClearAttendance(sessionId, submittedAt);
  audit.detail = {
    wasPresent: was.wasPresent.length ? was.wasPresent : undefined,
    wasAbsent: was.wasAbsent.length ? was.wasAbsent : undefined,
    wasExcused: was.wasExcused.length ? was.wasExcused : undefined,
  };
  return { sessionId };
});

/**
 * Delete an EMPTY session: no attendance submitted and no recording. Anyone
 * who runs the class may, because there is nothing in it to lose; a session
 * holding either is deleted by nobody, admin or not. Checked and deleted in one
 * transaction, so attendance submitted at the same moment is never deleted with it.
 */
async function applyDeleteSession(sessionId: string): Promise<void> {
  const db = getFirestore();
  const ref = db.collection(COLLECTIONS.sessions).doc(sessionId);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new HttpsError('not-found', 'No such session.');
    const session = snap.data() as SessionDoc;
    if (session.recordingId) throw new HttpsError('failed-precondition', 'This session has a recording, so it cannot be deleted.');
    if (session.attendanceSubmittedAt !== null) {
      throw new HttpsError('failed-precondition', 'Attendance has been taken for this session, so it cannot be deleted. Clear the attendance first.');
    }
    tx.delete(ref);
  });
  // The students' own copies of their marks go HERE and not only in
  // `onSessionWritten`: the delete callable answers once they are gone instead
  // of leaving a failed trigger's rows until something rewrites the session.
  // A failure is reported, not thrown: the session is already deleted and its
  // retry would find nothing to delete, losing the audit row.
  try {
    await reconcileAttendanceRecords(db, sessionId);
  } catch (e) {
    await reportError(e, { source: 'deleteSession:attendanceRecords' });
  }
}

export const deleteSession = auditedCall('deleteSession', async (req, audit) => {
  const { sessionId, courseId } = await sessionOf(req, audit);
  await requireCourseScope(req, courseId);
  await applyDeleteSession(sessionId);
  return { sessionId };
});
