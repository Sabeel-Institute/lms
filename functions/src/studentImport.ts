import { HttpsError, type CallableRequest } from 'firebase-functions/v2/https';
import { getAuth, type UserRecord } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import {
  ALLOWED_EMAIL_DOMAIN,
  COLLECTIONS,
  IMPORT_BATCH,
  MAX_IMPORT_ROWS,
  MAX_STUDENT_NAME,
  cleanEmail,
  cleanName,
  isAllowedStaffEmail,
  isEmailAddress,
  type CourseDoc,
  type ImportAccount,
  type ImportResult,
  type ImportStudent,
  type StudentDoc,
} from '@sabeel/shared';
import { auditedCall, recordAudit } from './audited';
import { enrol } from './enrollments';
import { requireCourseAdd, requireStaff } from './guards';
import { sendLinkToUid } from './passwordLinks';
import { reportedCall } from './reported';
import { reportError } from './sentry';
import { createStudentAccount, validateCourseIds } from './students';

/**
 * STUDENTS FROM A SPREADSHEET, in two calls. The screen reads the file, shows
 * it and lets it be corrected (`studentImport.ts` in @sabeel/shared); then:
 *
 *  - `checkStudentImport` says which of the addresses already have an account
 *    and whose, before anything is done, so every question is asked first.
 *  - `importStudents` takes the answers, a few students at a time: makes the
 *    accounts that do not exist, changes the names it was told to, and puts
 *    everyone in the chosen classes.
 *
 * EVERY STEP IS SAFE TO REPEAT. A student already there is not made again, one
 * already in a class is left in it, so an import cut off half way is finished
 * by running it again.
 */

const STAFF_ACCOUNT = `A ${ALLOWED_EMAIL_DOMAIN} address is a staff account.`;

/** Auth answers for at most this many addresses at once. */
const LOOKUP = 100;

/** Each address's account, if it has one. */
async function accountsFor(emails: string[]): Promise<Map<string, ImportAccount>> {
  const db = getFirestore();
  const out = new Map<string, ImportAccount>();
  for (let i = 0; i < emails.length; i += LOOKUP) {
    const { users } = await getAuth().getUsers(emails.slice(i, i + LOOKUP).map((email) => ({ email })));
    if (users.length === 0) continue;
    const records = await db.getAll(...users.map((u) => db.collection(COLLECTIONS.students).doc(u.uid)));
    users.forEach((u, n) => {
      const email = u.email as string;
      out.set(email, describeAccount(email, u, records[n].data() as StudentDoc | undefined));
    });
  }
  return out;
}

function describeAccount(email: string, user: UserRecord, student: StudentDoc | undefined): ImportAccount {
  if (!student) return { email, kind: 'refused', reason: 'This address belongs to an account that is not a student’s.' };
  if (student.status !== 'active' || user.disabled) {
    return { email, kind: 'refused', reason: `${student.displayName}’s account is disabled. An admin can re-enable it first.` };
  }
  return { email, kind: 'student', uid: user.uid, name: student.displayName, classes: student.classes };
}

function validEmails(data: unknown): string[] {
  const emails = (data as { emails?: unknown } | null)?.emails;
  if (!Array.isArray(emails) || emails.length > MAX_IMPORT_ROWS || !emails.every((e): e is string => typeof e === 'string' && isEmailAddress(e))) {
    throw new HttpsError('invalid-argument', `emails must list at most ${MAX_IMPORT_ROWS} email addresses.`);
  }
  return [...new Set(emails.map(cleanEmail))];
}

/** Who these addresses belong to. Any staff member may ask: they already read the whole directory. */
export const checkStudentImport = reportedCall(async (req) => {
  requireStaff(req);
  const found = await accountsFor(validEmails(req.data));
  return { accounts: [...found.values()] };
});

interface ImportInput {
  students: ImportStudent[];
  courseIds: string[];
}

function validateImport(data: unknown): ImportInput {
  const d = (data ?? {}) as { students?: unknown; courseIds?: unknown };
  if (!Array.isArray(d.students) || d.students.length === 0 || d.students.length > IMPORT_BATCH) {
    throw new HttpsError('invalid-argument', `Between 1 and ${IMPORT_BATCH} students at a time.`);
  }
  const courseIds = validateCourseIds(d.courseIds);
  const students = d.students.map((s: unknown): ImportStudent => {
    const r = (s ?? {}) as Record<string, unknown>;
    const email = typeof r.email === 'string' ? cleanEmail(r.email) : '';
    const name = typeof r.name === 'string' ? cleanName(r.name) : '';
    if (!isEmailAddress(email)) throw new HttpsError('invalid-argument', `${email || 'An empty address'} is not an email address.`);
    if (isAllowedStaffEmail(email, true)) throw new HttpsError('invalid-argument', `${email}: ${STAFF_ACCOUNT}`);
    if (!name || name.length > MAX_STUDENT_NAME) throw new HttpsError('invalid-argument', `${email} needs a name of at most ${MAX_STUDENT_NAME} characters.`);
    return { email, name, renameFrom: typeof r.renameFrom === 'string' ? r.renameFrom : null };
  });
  if (new Set(students.map((s) => s.email)).size !== students.length) {
    throw new HttpsError('invalid-argument', 'The same email address is there twice.');
  }
  return { students, courseIds };
}

/**
 * A student's name, changed from the one the person importing saw. One that
 * has moved since is a colleague's change and is kept.
 *
 * The sign-in account's copy, which their emails greet them by, goes FIRST:
 * the record is what the next run compares, so one that failed after the
 * record was written would never be finished.
 */
async function renameStudentRecord(uid: string, from: string, to: string): Promise<'renamed' | 'same' | 'moved'> {
  const db = getFirestore();
  const ref = db.collection(COLLECTIONS.students).doc(uid);
  const seen = ((await ref.get()).data() as StudentDoc).displayName;
  if (seen !== from && seen !== to) return 'moved';
  await getAuth().updateUser(uid, { displayName: to });
  let kept = '';
  const outcome = await db.runTransaction(async (tx) => {
    const now = ((await tx.get(ref)).data() as StudentDoc).displayName;
    kept = now;
    if (now === to) return 'same';
    if (now !== from) return 'moved';
    tx.update(ref, { displayName: to });
    return 'renamed';
  });
  if (outcome === 'moved') await getAuth().updateUser(uid, { displayName: kept });
  return outcome;
}

/** One student, start to finish. Never throws: what went wrong is the row's `problem`, and the rest go on. */
async function importOne(req: CallableRequest, callerUid: string, s: ImportStudent, courseIds: string[]): Promise<ImportResult> {
  const out: ImportResult = { email: s.email, created: false, renamed: false, enrolled: [], emailSent: null, problem: null };
  try {
    const account = (await accountsFor([s.email])).get(s.email);
    if (account?.kind === 'refused') return { ...out, problem: account.reason };
    let uid: string;
    if (!account) {
      uid = (await createStudentAccount(callerUid, { displayName: s.name, email: s.email })).uid;
      out.created = true;
    } else {
      uid = account.uid;
      if (s.renameFrom !== null) {
        const outcome = await renameStudentRecord(uid, s.renameFrom, s.name);
        out.renamed = outcome === 'renamed';
        if (outcome === 'moved') {
          out.problem = 'Their name was changed by someone else meanwhile, so it was left as it is.';
          out.problemCode = 'name-moved';
        }
        if (out.renamed) {
          await recordAudit(req, {
            action: 'renameStudent',
            courseId: null,
            targets: { studentUid: uid },
            detail: { name: s.name, previousName: s.renameFrom },
          });
        }
      }
    }
    // The email before the classes: an account that exists has its link even
    // if a class then refuses, and running it again sends no second one.
    if (out.created) {
      const mail = await sendLinkToUid(uid);
      out.emailSent = mail.status !== 'failed';
      if (mail.status === 'failed') await reportError(new Error(`Set-password link for ${uid} not sent: ${mail.error}`), { source: 'importStudents' });
      await recordAudit(req, {
        action: 'createStudent',
        courseId: null,
        targets: { studentUid: uid },
        detail: { email: s.email, mail: mail.status },
      });
    }
    for (const courseId of courseIds) {
      try {
        const made = await enrol(callerUid, { studentUid: uid, courseId }, { requireRunning: true });
        out.enrolled.push(courseId);
        await recordAudit(req, {
          action: 'createEnrollment',
          courseId,
          targets: { studentUid: uid, courseId },
          ...(made.reenrolled ? { detail: { reenrolled: true } } : {}),
        });
      } catch (e) {
        // In it already, which is what was asked for.
        if (!(e instanceof HttpsError && e.code === 'already-exists')) throw e;
      }
    }
    return out;
  } catch (e) {
    if (!(e instanceof HttpsError)) await reportError(e, { source: 'importStudents' });
    // A later error replaces any earlier name-kept note, so the row is not
    // mistaken for finished while something else still needs another run.
    const { problemCode: _kept, ...rest } = out;
    return { ...rest, problem: e instanceof HttpsError ? e.message : 'Something went wrong with this one. Import the file again to finish it.' };
  }
}

/** How many students are worked on at once: each is a few seconds of Auth, Firestore and email. */
const AT_ONCE = 5;

async function applyImport(req: CallableRequest, callerUid: string, input: ImportInput): Promise<ImportResult[]> {
  const db = getFirestore();
  // Every class checked before anyone is made, so a class deleted or archived
  // since the screen listed it stops the import rather than half of each row.
  for (const courseId of input.courseIds) {
    const course = (await db.collection(COLLECTIONS.courses).doc(courseId).get()).data() as CourseDoc | undefined;
    if (!course) throw new HttpsError('not-found', 'One of those classes is no longer there. Choose the classes again.');
    if (!course.effectiveActive) throw new HttpsError('failed-precondition', `${course.name} is archived. Choose the classes again.`);
  }
  const results: ImportResult[] = [];
  for (let i = 0; i < input.students.length; i += AT_ONCE) {
    results.push(...(await Promise.all(input.students.slice(i, i + AT_ONCE).map((s) => importOne(req, callerUid, s, input.courseIds)))));
  }
  return results;
}

export const importStudents = auditedCall(
  'importStudents',
  async (req, audit) => {
    const callerUid = requireStaff(req);
    const input = validateImport(req.data);
    // Any teacher adds students to any running class (`requireCourseAdd`).
    for (const courseId of input.courseIds) await requireCourseAdd(req, courseId);
    const results = await applyImport(req, callerUid, input);
    const tally = (n: number) => n || undefined;
    audit.detail = {
      created: tally(results.filter((r) => r.created).length),
      renamed: tally(results.filter((r) => r.renamed).length),
      enrolled: tally(results.reduce((n, r) => n + r.enrolled.length, 0)),
      refused: tally(results.filter((r) => r.problem !== null).length),
    };
    audit.noop = results.every((r) => !r.created && !r.renamed && r.enrolled.length === 0);
    return { results };
  },
  [],
  { timeoutSeconds: 300 },
);
