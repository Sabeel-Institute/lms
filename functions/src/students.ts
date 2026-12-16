import { HttpsError } from 'firebase-functions/v2/https';
import { auditedCall } from './audited';
import { reconcileStudentCoursework } from './coursework';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import {
  ALLOWED_EMAIL_DOMAIN,
  COLLECTIONS,
  NEW_STUDENT_ACCESS,
  enrollmentId,
  isAllowedStaffEmail,
  openStretch,
  type CourseDoc,
  type EnrollmentDoc,
  type StudentDoc,
  type UserStatus,
} from '@sabeel/shared';
import { requireAdmin, requireCourseScope, requireStaff } from './guards';
import { shutOutAccount } from './shutOut';
import { sendLinkToUid } from './passwordLinks';
import { reportError } from './sentry';

export interface CreateStudentInput {
  displayName: string;
  email: string;
  /** The classes to enrol into in the same operation: none, one or several. */
  courseIds: string[];
}

/** The classes a request names, each once. An empty list is no class; a missing one is a mistake. */
export function validateCourseIds(value: unknown): string[] {
  // A website tab still open from before a student could join several.
  if (value === undefined) throw new HttpsError('invalid-argument', 'This page is out of date. Reload it and try again.');
  if (!Array.isArray(value) || value.length > 50 || !value.every((c): c is string => typeof c === 'string' && !!c.trim())) {
    throw new HttpsError('invalid-argument', 'courseIds must be a list of class ids.');
  }
  return [...new Set(value.map((c) => c.trim()))];
}

export function validateCreateStudent(data: unknown): CreateStudentInput {
  const d = data as Partial<CreateStudentInput> | null;
  const displayName = typeof d?.displayName === 'string' ? d.displayName.trim() : '';
  const email = typeof d?.email === 'string' ? d.email.trim().toLowerCase() : '';
  if (!displayName) throw new HttpsError('invalid-argument', 'Full name is required.');
  if (displayName.length > 120) throw new HttpsError('invalid-argument', 'That name is too long.');
  // Deliberately loose: Firebase Auth is the real validator and rejects a
  // malformed address on creation. Duplicating its rules here would only add a
  // second, subtly different definition of "valid email".
  if (!email.includes('@')) throw new HttpsError('invalid-argument', 'A valid email is required.');
  /*
   * NEVER A STAFF ADDRESS. Staff are Google identities on the institute's
   * domain; a student is an email-and-password account created here with no
   * credential and an unverified address. Make one for a colleague's address
   * and Firebase's one-account-per-email rule folds their first Google sign-in
   * INTO it: no new user, so `onUserCreate` never runs, no staffUsers document,
   * never in the approval queue, and `setStaffAccess` finds nobody — an
   * onboarding lockout only the console can undo.
   */
  if (isAllowedStaffEmail(email, true)) {
    throw new HttpsError(
      'invalid-argument',
      `A ${ALLOWED_EMAIL_DOMAIN} address is a staff account. Staff sign in with Google.`,
    );
  }

  return { displayName, email, courseIds: validateCourseIds(d?.courseIds) };
}

/**
 * Creates a student account: Auth user, claims, and the mirror document.
 *
 * Students arrive ACTIVE — staff creating them is the approval. There is no
 * pending state and no separate email verification: the address was asserted by
 * staff, and completing the set-password link is itself proof of mailbox
 * control.
 *
 * Creating the account WITHOUT a password is what keeps the auth-create trigger
 * from racing this function — a password-less user has no provider at all, which
 * is the trigger's signal for "Admin-SDK provisioned, leave alone" (see
 * provision.ts). It is also, therefore, load-bearing for security: the trigger
 * deletes any account that already has a `password` provider when it fires,
 * because that can only have come from a client-side sign-up.
 */
export async function createStudentAccount(
  callerUid: string,
  input: Omit<CreateStudentInput, 'courseIds'>,
  courseIds: readonly string[] = [],
) {
  const auth = getAuth();
  const db = getFirestore();

  // The courses FIRST, before anything exists. Looked up after the account was
  // created, a stale course id left an Auth user with student claims and no
  // student document — unreachable by the app, and blocking that address
  // ("already has an account") until somebody found it in the console. A
  // manager's scope check already reads the course before this runs; an
  // admin's does not, so this is where the order is guaranteed.
  const courseRefs = courseIds.map((id) => db.collection(COLLECTIONS.courses).doc(id));
  const coursesOf = (snaps: FirebaseFirestore.DocumentSnapshot[]) =>
    snaps.map((snap) => {
      if (!snap.exists) throw new HttpsError('not-found', 'No such course.');
      const course = snap.data() as CourseDoc;
      if (!course.effectiveActive) throw new HttpsError('failed-precondition', `${course.name} is archived. Choose the classes again.`);
      return { id: snap.id, course };
    });
  if (courseRefs.length) coursesOf(await db.getAll(...courseRefs));

  let user;
  try {
    user = await auth.createUser({
      email: input.email,
      displayName: input.displayName,
      // No password: the student sets their own from the emailed link. Inventing
      // a temporary one would mean a working credential nobody intended to exist.
      emailVerified: false,
    });
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === 'auth/email-already-exists') {
      throw new HttpsError('already-exists', 'That email already has an account.');
    }
    if (code === 'auth/invalid-email') {
      throw new HttpsError('invalid-argument', 'That email address is not valid.');
    }
    throw e;
  }

  try {
    // Claims before the document, for the same reason as the auth trigger: rules
    // trust the token, so a half-completed create leaves an account that can do
    // nothing rather than one that looks authorised but is not.
    await auth.setCustomUserClaims(user.uid, { ...NEW_STUDENT_ACCESS });

    // Student record and enrolments in one transaction, so the courses picked at
    // creation time cannot end up half-applied — an account with no course is
    // recoverable, an enrolment pointing at a student record that was never
    // written is not. And the courses are read AGAIN in it, like everything
    // that puts a student in a class: making the account takes a second, and
    // one deleted in it would leave them enrolled in nothing, one renamed under
    // its old name.
    await db.runTransaction(async (tx) => {
      const courses = courseRefs.length ? coursesOf(await tx.getAll(...courseRefs)) : [];
      const now = Date.now();
      const doc: StudentDoc = {
        displayName: input.displayName,
        email: input.email,
        role: 'student',
        status: 'active',
        createdAt: now,
        createdBy: callerUid,
        classes: Object.fromEntries(courses.map(({ id, course }) => [id, course.name])),
      };
      tx.set(db.collection(COLLECTIONS.students).doc(user.uid), doc);
      for (const { id, course } of courses) {
        const enrollment: EnrollmentDoc = {
          studentUid: user.uid,
          courseId: id,
          cohortId: course.cohortId,
          active: true,
          stretches: openStretch([], now),
          enrolledBy: callerUid,
        };
        tx.set(db.collection(COLLECTIONS.enrollments).doc(enrollmentId(user.uid, id)), enrollment);
      }
    });
  } catch (e) {
    // An account with no student document is one the app cannot reach and the
    // address cannot be reused. Take it back out, so a retry starts clean; the
    // trigger ignores Admin-SDK users, so nothing races this.
    await auth.deleteUser(user.uid).catch(() => undefined);
    throw e;
  }

  // No RECORDING obligations at creation time: listening is attendance-driven
  // and starts from enrolment onward, so nothing published earlier is
  // retroactively granted. ASSIGNMENTS are different — they are the class's
  // current work, so a student created into a course gets every posted one not
  // yet past its due date. A failure here must not make the committed account
  // look uncreated (its retry would say the email already has an account): it
  // is reported and queued for the daily sweep.
  for (const id of courseIds) {
    try {
      await reconcileStudentCoursework(id, user.uid);
    } catch (e) {
      await reportError(e, { source: 'createStudentAccount:coursework', courseId: id });
      await db
        .collection(COLLECTIONS.cleanupTasks)
        .add({ reconcileCoursework: { courseId: id, studentUid: user.uid } })
        .catch((err: unknown) => reportError(err, { source: 'createStudentAccount:cleanupTask' }));
    }
  }
  return { uid: user.uid, email: input.email };
}

export const createStudent = auditedCall('createStudent', async (req, audit) => {
  const input = validateCreateStudent(req.data);
  // Scope is checked BEFORE the account is created: a manager naming a class
  // they do not run must fail with nothing written, not leave an orphan Auth
  // user behind.
  const callerUid = requireStaff(req);
  for (const courseId of input.courseIds) await requireCourseScope(req, courseId);
  const created = await createStudentAccount(callerUid, input, input.courseIds);
  // The set-password email, from the institute's address. A failed send
  // leaves the account as it is: staff resend from the student's page, and
  // the answer says which of the two happened.
  const mail = await sendLinkToUid(created.uid);
  if (mail.status === 'failed') {
    await reportError(new Error(`Set-password link for ${created.uid} not sent: ${mail.error}`), { source: 'createStudent' });
  }
  // THE ACCOUNT IT MADE. Nothing in the request names it — the uid does not
  // exist until the line above — so the derivation had nothing to pick up, and
  // the most privilege-adjacent thing a manager can do audited as "someone
  // created a student", with no way to tell which.
  //
  // Under `studentUid`, the key every other action on a student carries, so
  // that one query — `targets.studentUid == uid` — is the whole of a student's
  // history. It is what the student's page reads.
  audit.targets.studentUid = created.uid;
  audit.detail = { email: created.email, mail: mail.status };
  // An entry of its own for each course, as an import and the course's own
  // page write: it is that course's history as well as the student's.
  audit.then = input.courseIds.map((courseId) => ({
    action: 'createEnrollment',
    courseId,
    targets: { studentUid: created.uid, courseId },
  }));
  return { ...created, emailSent: mail.status !== 'failed' };
});

export interface StudentAccessInput {
  uid: string;
  status: Extract<UserStatus, 'active' | 'disabled'>;
}

export function validateStudentAccess(data: unknown): StudentAccessInput {
  const d = data as Partial<StudentAccessInput> | null;
  if (!d || typeof d.uid !== 'string' || !d.uid) {
    throw new HttpsError('invalid-argument', 'uid is required.');
  }
  if (d.status !== 'active' && d.status !== 'disabled') {
    throw new HttpsError('invalid-argument', 'status must be active or disabled.');
  }
  return { uid: d.uid, status: d.status };
}

/**
 * Enable or disable a student.
 *
 * Disabling preserves all history, enrollments and ledger entries — the brief is
 * explicit that normal operations never delete. It also shuts the account out
 * (`shutOutAccount`): the Auth user, the tokens already issued and the device
 * registrations, so an already-signed-in session cannot keep working off a
 * cached token and no reminder reaches a phone the account no longer holds.
 */
export async function applyStudentAccess(input: StudentAccessInput) {
  const db = getFirestore();
  const ref = db.collection(COLLECTIONS.students).doc(input.uid);
  const snap = await ref.get();
  if (!snap.exists) throw new HttpsError('not-found', 'No such student.');
  if ((snap.data() as StudentDoc).status === 'deleted') throw new HttpsError('failed-precondition', 'That account has been deleted.');

  if (input.status === 'disabled') await shutOutAccount(input.uid);
  else await getAuth().updateUser(input.uid, { disabled: false });
  await getAuth().setCustomUserClaims(input.uid, { role: 'student', status: input.status });
  await ref.update({ status: input.status });
  return { uid: input.uid, status: input.status };
}

// Enable/disable is directory-level (a student spans courses) → admin-only audit.
export const setStudentAccess = auditedCall('setStudentAccess', async (req, audit) => {
  requireAdmin(req);
  const input = validateStudentAccess(req.data);
  // The payload says `uid`; the log says `studentUid`, like every other action
  // on a student, so the student's page finds this with the same query it finds
  // their enrolments.
  audit.targets.studentUid = input.uid;
  audit.detail = { status: input.status };
  return applyStudentAccess(input);
});
