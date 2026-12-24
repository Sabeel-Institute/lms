import type { StudentDoc } from '@sabeel/shared';

export type StudentFilter = 'noClass' | 'neverSignedIn';

/** Whether a student is one of those asked for: every filter that is on, together. */
export function passesFilters(s: Pick<StudentDoc, 'classes' | 'firstSignedInAt'>, on: ReadonlySet<StudentFilter>): boolean {
  if (on.has('noClass') && Object.keys(s.classes).length > 0) return false;
  if (on.has('neverSignedIn') && s.firstSignedInAt !== undefined) return false;
  return true;
}

/** The names of a student's current classes, in order. */
export const classNames = (s: Pick<StudentDoc, 'classes'>): string[] => Object.values(s.classes).sort((a, b) => a.localeCompare(b));
