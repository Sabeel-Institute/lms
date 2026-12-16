import { hasRecordingAccess, isOverdue, type AssignmentDoc, type GivenRecordingDoc } from './assignments';
import { closesOn, countsFromTally, type CourseworkDoc, type CourseworkTally } from './coursework';
import type { SessionDoc } from './types';

/** What archiving would cut short in a class, or in a cohort's classes together. */
export interface StillOpen {
  /** Posted assignments a student can still hand in, on time or late. */
  assignments: number;
  /** Work handed in and not graded, and graded and not returned. */
  toGrade: number;
  toReturn: number;
  /** Recordings at least one student can play today, required or given, and the last date any is open until. */
  recordings: number;
  recordingsUntil: string | null;
  /** Classes that have met with no attendance submitted. */
  registers: number;
}

const NOTHING_OPEN: StillOpen = { assignments: 0, toGrade: 0, toReturn: 0, recordings: 0, recordingsUntil: null, registers: 0 };

/** A session that has met and whose attendance was never submitted: Today's `attendance` row. */
export const registerMissing = (s: Pick<SessionDoc, 'attendanceSubmittedAt' | 'date'>, today: string) =>
  s.attendanceSubmittedAt === null && s.date <= today;

/**
 * What is still open in one RUNNING class, from the same functions its pages
 * and Today count with: an assignment's figures from its stored tally, a
 * recording's access from the grant or the given date.
 */
export function stillOpenInClass(
  cls: {
    coursework: (CourseworkDoc & { id: string })[];
    tallies: ReadonlyMap<string, CourseworkTally>;
    sessions: Pick<SessionDoc, 'attendanceSubmittedAt' | 'date'>[];
    assignments: Pick<AssignmentDoc, 'recordingId' | 'active' | 'dueDate'>[];
    given: Pick<GivenRecordingDoc, 'recordingId' | 'openUntil' | 'studentUid'>[];
    /** The class's published recordings: a given one that is unpublished plays for nobody. */
    published: ReadonlySet<string>;
    /** The uids enrolled in it now. */
    enrolled: ReadonlySet<string>;
  },
  today: string,
): StillOpen {
  const out = { ...NOTHING_OPEN };
  for (const cw of cls.coursework) {
    if (cw.status !== 'posted') continue;
    const tally = cls.tallies.get(cw.id);
    const counts = tally ? countsFromTally(tally, today, true) : null;
    // By the class's dates, or by one student's own: more time given to one
    // keeps the assignment open after it has closed to the rest.
    const open = (cw.closedAt === null && !isOverdue(closesOn(cw), today)) || (counts !== null && counts.notInYet + counts.pastDue > 0);
    if (open) out.assignments += 1;
    out.toGrade += counts?.toGrade ?? 0;
    out.toReturn += counts?.toReturn ?? 0;
  }
  const until = new Map<string, string>();
  const keep = (recordingId: string, date: string) => {
    if (date > (until.get(recordingId) ?? '')) until.set(recordingId, date);
  };
  for (const a of cls.assignments) if (hasRecordingAccess(a, today)) keep(a.recordingId, a.dueDate);
  for (const g of cls.given) {
    // One given to a student who has left stays on record and plays for nobody.
    if (cls.enrolled.has(g.studentUid) && cls.published.has(g.recordingId) && !isOverdue(g.openUntil, today)) keep(g.recordingId, g.openUntil);
  }
  out.recordings = until.size;
  out.recordingsUntil = [...until.values()].sort().pop() ?? null;
  out.registers = cls.sessions.filter((s) => registerMissing(s, today)).length;
  return out;
}

/** A cohort's classes together. */
export function sumStillOpen(all: readonly StillOpen[]): StillOpen {
  return all.reduce(
    (sum, s) => ({
      assignments: sum.assignments + s.assignments,
      toGrade: sum.toGrade + s.toGrade,
      toReturn: sum.toReturn + s.toReturn,
      recordings: sum.recordings + s.recordings,
      recordingsUntil: [sum.recordingsUntil, s.recordingsUntil].filter((d): d is string => d !== null).sort().pop() ?? null,
      registers: sum.registers + s.registers,
    }),
    NOTHING_OPEN,
  );
}

const n = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/**
 * What is still open, one line each, saying what archiving does to it. Empty
 * when nothing is. `recordings` says what becomes of the open recordings:
 * closed, kept until their dates, or (a cohort whose classes differ) both.
 */
export function stillOpenLines(open: StillOpen, recordings: 'close' | 'stay' | 'mixed'): string[] {
  const lines: string[] = [];
  if (open.assignments) lines.push(`${n(open.assignments, 'assignment is', 'assignments are')} still taking work. Nothing more can be handed in.`);
  if (open.toGrade) lines.push(`${n(open.toGrade, 'piece of work is', 'pieces of work are')} handed in and not graded.`);
  if (open.toReturn) lines.push(`${n(open.toReturn, 'piece of work is', 'pieces of work are')} graded and not returned.`);
  if (open.recordings) {
    const fate = {
      close: 'Archiving closes them to students.',
      stay: 'They stay open until their dates.',
      mixed: 'They close, except in classes set to keep recordings open once archived.',
    }[recordings];
    lines.push(`${n(open.recordings, 'recording is', 'recordings are')} open to students until as late as ${open.recordingsUntil}. ${fate}`);
  }
  if (open.registers) lines.push(`${n(open.registers, 'session has', 'sessions have')} no attendance taken.`);
  return lines;
}
