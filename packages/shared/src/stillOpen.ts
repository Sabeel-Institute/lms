import { isOverdue } from './assignments';
import { closesOn, type CourseworkDoc } from './coursework';
import type { SessionDoc } from './types';

/** What archiving would cut short in a class, or in a cohort's classes together. */
export interface StillOpen {
  /** Posted assignments still taking work by the class's dates. */
  assignments: number;
  /** Classes that have met with no attendance submitted. */
  registers: number;
}

/** A session that has met and whose attendance was never submitted: Today's `attendance` row. */
export const registerMissing = (s: Pick<SessionDoc, 'attendanceSubmittedAt' | 'date'>, today: string) =>
  s.attendanceSubmittedAt === null && s.date <= today;

/** What is still open in one running class. */
export function stillOpenInClass(
  cls: {
    coursework: Pick<CourseworkDoc, 'status' | 'closedAt' | 'dueDate' | 'lateUntil'>[];
    sessions: Pick<SessionDoc, 'attendanceSubmittedAt' | 'date'>[];
  },
  today: string,
): StillOpen {
  return {
    assignments: cls.coursework.filter((cw) => cw.status === 'posted' && cw.closedAt === null && !isOverdue(closesOn(cw), today)).length,
    registers: cls.sessions.filter((s) => registerMissing(s, today)).length,
  };
}

/** A cohort's classes together. */
export function sumStillOpen(all: readonly StillOpen[]): StillOpen {
  return all.reduce((sum, s) => ({ assignments: sum.assignments + s.assignments, registers: sum.registers + s.registers }), {
    assignments: 0,
    registers: 0,
  });
}

const n = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** What is still open, one line each; empty when nothing is. */
export function stillOpenLines(open: StillOpen): string[] {
  const lines: string[] = [];
  if (open.assignments) lines.push(`${n(open.assignments, 'assignment is', 'assignments are')} still taking work. Nothing more can be handed in.`);
  if (open.registers) lines.push(`${n(open.registers, 'session has', 'sessions have')} no attendance taken.`);
  return lines;
}
