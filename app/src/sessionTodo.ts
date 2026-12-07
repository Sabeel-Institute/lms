import type { SessionDoc } from '@sabeel/shared';

/**
 * What a course's Sessions list tags on one session: what is still to do.
 *
 * ONLY ONCE THE CLASS HAS MET. A term's sessions are often created on the first
 * day, and tagging the ones still to come "Attendance not taken" and "No
 * recording" made the list a wall of tags in which the class actually overdue
 * was no louder than next month's. Today's queue asks the same question
 * (`met >= 0`), so the two agree on what is owed.
 *
 * Every class owes its attendance; a class marked not recorded owes no
 * recording. Pure, so it is tested without the screen.
 */
export function outstandingTags(
  s: Pick<SessionDoc, 'date' | 'attendanceSubmittedAt' | 'recordingId' | 'notRecorded'>,
  today: string,
): string[] {
  if (s.date > today) return [];
  return [
    s.attendanceSubmittedAt ? null : 'Attendance not taken',
    s.recordingId || s.notRecorded ? null : 'No recording',
  ].filter((x): x is string => x !== null);
}
