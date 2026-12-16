import type { StudentDoc } from '@sabeel/shared';

/** Letters only as they sound: case and accents out, so "fatima" finds "Fátima". */
const plain = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

/** Whether a name holds every word typed, in any order: "khan ali" finds Ali Khan. */
export function matchesName(name: string, search: string): boolean {
  const n = plain(name);
  return plain(search).split(/\s+/).every((word) => n.includes(word));
}

export type StudentFilter = 'noClass' | 'neverSignedIn';

/** Whether a student is one of those asked for: every filter that is on, together. */
export function passesFilters(s: Pick<StudentDoc, 'classes' | 'firstSignedInAt'>, on: ReadonlySet<StudentFilter>): boolean {
  if (on.has('noClass') && Object.keys(s.classes).length > 0) return false;
  if (on.has('neverSignedIn') && s.firstSignedInAt !== undefined) return false;
  return true;
}

/** The names of a student's current classes, in order. */
export const classNames = (s: Pick<StudentDoc, 'classes'>): string[] => Object.values(s.classes).sort((a, b) => a.localeCompare(b));
