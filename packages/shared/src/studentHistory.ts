import type { AuditEntryDoc } from './audit';
import type { StudentDoc } from './types';
import type { StudentHistoryRow } from './workbooks';

const FIRST_SIGN_IN = 'First signed in';
const LINK_SENT = 'Set-password link sent';
const LINK_FAILED = 'Password link not sent: the email failed';

/**
 * A student's history, read out of the audit log.
 *
 * NOT A SECOND RECORD. Every change staff make to a student already lands in
 * `auditLog` through the `auditedCall` wrapper, tagged with the student's uid
 * under `targets.studentUid` — so a student's history is one query on the log
 * that exists, not an events collection kept in step with it. What this module
 * adds is the reading: which of those rows are about the student's standing
 * (their account, their enrolments), and how each is said on their page.
 *
 * The actions that are NOT here are deliberate. A completion override or an
 * attendance submission names the student too, but belongs to a recording's
 * ledger or a session's register, where it is already shown with its context.
 */
export interface StudentEvent {
  id: string;
  at: number;
  actorUid: string;
  /** What happened, as a sentence fragment: "Enrolled in Hikam Foundations". */
  what: string;
}

/**
 * The sentence for one audit row, or `null` when the row is not part of the
 * student's history.
 *
 * `courseLabel` names a course (with its cohort, since the same course name
 * recurs term after term), or answers null for one the reader does not run or
 * that has since been deleted: the name the entry was written with stands then.
 *
 * Every branch has a fallback for a row whose `detail` predates the field it
 * reads — `setEnrollmentActive` audited without its boolean until the history
 * needed it — and the fallback says less rather than guessing: "Enrolment
 * changed" is true of both directions, and a wrong "Removed" on a student who
 * came back is exactly the sentence this page must never print.
 */
export function describeStudentEvent(
  e: AuditEntryDoc,
  courseLabel: (courseId: string) => string | null,
): string | null {
  const course = () => {
    const id = e.courseId ?? '';
    return courseLabel(id) ?? e.names?.[id] ?? 'a class no longer in the app';
  };
  switch (e.action) {
    case 'createStudent':
      // The account itself is dated from the student document, which every
      // student has whether or not their creation was logged under this key.
      // What the log adds is the enrolment made in the same step.
      // Older rows carried the class and the first email together; a failed
      // first email must still be visible there.
      if (e.courseId) return e.detail?.mail === 'failed' ? `Enrolled in ${course()} · ${LINK_FAILED}` : `Enrolled in ${course()}`;
      // Or, made into no class, the email that went with it: the first answer
      // to a student who cannot get in.
      return e.detail?.mail === 'failed' ? LINK_FAILED : e.detail?.mail === 'sent' ? LINK_SENT : null;
    case 'createEnrollment':
      return `${e.detail?.reenrolled === true ? 'Re-enrolled' : 'Enrolled'} in ${course()}`;
    case 'setEnrollmentActive':
      return e.detail?.active === false
        ? `Removed from ${course()}`
        : e.detail?.active === true
          ? `Re-enrolled in ${course()}`
          : `Enrolment changed in ${course()}`;
    case 'setStudentAccess':
      return e.detail?.status === 'disabled'
        ? 'Account disabled'
        : e.detail?.status === 'active'
          ? 'Account re-enabled'
          : 'Account access changed';
    case 'renameStudent':
      return `Name changed from ${String(e.detail?.previousName)} to ${String(e.detail?.name)}`;
    case 'firstSignIn':
      // Drawn from the student's record, which says it for those who first
      // signed in before the log kept it.
      return null;
    case 'deleteAccount':
      return 'Account deleted';
    case 'sendPasswordLink':
      // Which link, and whether it went: the question a student who cannot
      // get in is asked first.
      return e.detail?.mail === 'failed'
        ? LINK_FAILED
        : e.detail?.kind === 'reset'
          ? 'Password reset link sent'
          : LINK_SENT;
    default:
      return null;
  }
}

/**
 * A second row saying the same thing as the one before it, by the same person,
 * this soon after, is the same tap twice — not a second event.
 *
 * Two "Enrolled in Tafseer" rows 24 ms apart reached production from one
 * double-tapped row before the server refused the second call. The log keeps
 * both, and the audit screen shows both, because both calls ran; the student's
 * page is about what happened to the student, and one thing did.
 */
const SAME_TAP_MS = 60_000;

/**
 * The rows for the page, OLDEST FIRST — a history starts at the beginning.
 *
 * The query behind this is newest-first with a cap, like every read of the
 * audit log, so the cap keeps the most recent events rather than the oldest;
 * the order is turned round here for reading. Rows that are not about the
 * student's standing are dropped, not shown raw.
 */
export function studentHistory(
  entries: readonly (AuditEntryDoc & { id: string })[],
  courseLabel: (courseId: string) => string | null,
  student: Pick<StudentDoc, 'firstSignedInAt'> & { uid: string },
): StudentEvent[] {
  const rows: StudentEvent[] = [];
  if (student.firstSignedInAt !== undefined) {
    rows.push({ id: 'first-sign-in', at: student.firstSignedInAt, actorUid: student.uid, what: FIRST_SIGN_IN });
  }
  for (const e of entries) {
    const what = describeStudentEvent(e, courseLabel);
    if (what) rows.push({ id: e.id, at: e.at, actorUid: e.actorUid, what });
  }
  return oneRowPerTap(rows);
}

/** Oldest first, with a repeat of the row before it, by the same person this soon after, dropped. */
function oneRowPerTap<R extends { at: number; actorUid: string; what: string }>(rows: R[]): R[] {
  const out: R[] = [];
  for (const r of [...rows].sort((a, b) => a.at - b.at)) {
    const prev = out[out.length - 1];
    const sameTap = prev !== undefined && prev.what === r.what && prev.actorUid === r.actorUid && r.at - prev.at <= SAME_TAP_MS;
    if (!sameTap) out.push(r);
  }
  return out;
}

/**
 * One newest-first read of the log, sent in parts, put back together.
 *
 * Each part stops at `cap` rows, and a part that did is missing whatever is
 * older than its last row; so nothing older than that is kept from the other
 * parts either. What comes back is the most recent history without a gap in
 * it, at most `cap` rows, and `complete` only when no part was cut short and
 * nothing had to be left out.
 */
export function mergeNewestFirst<R extends { at: number }>(
  parts: readonly (readonly R[])[],
  cap: number,
  key?: (row: R) => string | undefined,
): { rows: R[]; complete: boolean } {
  const cut = parts.filter((p) => p.length >= cap).map((p) => p[p.length - 1].at);
  const from = cut.length ? Math.max(...cut) : -Infinity;
  const flat = parts
    .flat()
    .filter((r) => r.at >= from)
    .sort((a, b) => b.at - a.at);
  // The same document can arrive in more than one query part (account history
  // and a course part overlap). Remove repeats BEFORE the cap, or they take
  // slots from older rows that belong in the history.
  let rows: R[];
  if (key) {
    const seen = new Set<string>();
    rows = [];
    for (const r of flat) {
      const id = key(r);
      if (id !== undefined) {
        if (seen.has(id)) continue;
        seen.add(id);
      }
      rows.push(r);
    }
  } else {
    rows = flat;
  }
  return { rows: rows.slice(0, cap), complete: cut.length === 0 && rows.length <= cap };
}

/**
 * The student workbook's History tab: the page's history, rows for the
 * overrides beside it, and the account's creation first, as the page shows it
 * whether or not its audit row is among those read. Built row by row, a
 * double tap's two enrolments were both in the file the page shows as one.
 */
export function workbookHistory(
  entries: readonly AuditEntryDoc[],
  courseLabel: (courseId: string) => string | null,
  student: Pick<StudentDoc, 'createdAt' | 'createdBy' | 'firstSignedInAt'> & { uid: string },
): StudentHistoryRow[] {
  const own = (what: string, at: number, actorUid: string): StudentHistoryRow => ({ at, actorUid, what, courseId: null, detail: '' });
  return [
    own('Account created', student.createdAt, student.createdBy),
    ...oneRowPerTap([
      ...(student.firstSignedInAt === undefined ? [] : [own(FIRST_SIGN_IN, student.firstSignedInAt, student.uid)]),
      ...entries.flatMap((e) => describeHistoryRow(e, courseLabel) ?? []),
    ]),
  ];
}

/**
 * A row for the student workbook's History tab: the standing events above,
 * plus the ones the page leaves to their own screens — a completion override
 * and its removal — because a file that has the term in it can hold them
 * beside the listening they changed. `null` for a row that is not about this
 * student (an attendance submission names the whole roster, say).
 */
function describeHistoryRow(
  e: AuditEntryDoc,
  courseLabel: (courseId: string) => string | null,
): StudentHistoryRow | null {
  const standing = describeStudentEvent(e, courseLabel);
  const reason = typeof e.detail?.reason === 'string' ? e.detail.reason : '';
  const row = (what: string, detail = '') => ({
    at: e.at,
    actorUid: e.actorUid,
    what,
    courseId: e.courseId,
    ...(e.courseId && !courseLabel(e.courseId) ? { courseName: e.names?.[e.courseId] ?? '' } : {}),
    detail,
  });
  if (standing) return row(standing);
  if (e.action === 'overrideCompletion') {
    return row(e.detail?.completed === false ? 'Marked not complete by staff' : 'Marked complete by staff', reason);
  }
  if (e.action === 'clearCompletionOverride') return row('Staff mark removed', reason);
  return null;
}
