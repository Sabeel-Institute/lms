import { useState } from 'react';
import { useAllCoursesState, useCohortsState } from './structure';

export interface CourseOption {
  id: string;
  name: string;
  cohortName: string;
}

/**
 * The courses this staff member may enrol into.
 *
 * An admin sees every ACTIVE course in every cohort (not just the latest — a
 * course in an older semester was invisible before, and two courses that share
 * a name across semesters looked like one). A manager sees only their own —
 * which is also all the security rules would let them read. Each option carries
 * its cohort name so same-named courses are distinguishable. Both roles may
 * read cohorts.
 *
 * ARCHIVED COURSES ARE NOT OFFERED. A new student is being enrolled into
 * something that is running, and by the third term the archived courses
 * outnumbered the live ones in this list — "Hikam Foundations" three times
 * over, two of them finished. `effectiveActive` is the test, so a course
 * switched off by its cohort's archiving goes too. Enrolling into an archived
 * course is still possible, deliberately, from the course's own page.
 */
function useCourseOptions(isAdmin: boolean, uid: string): { options: CourseOption[]; ready: boolean } {
  const cohorts = useCohortsState(true);
  // EVERY RUNNING COURSE, for every teacher: any of them may add a student to
  // any course that runs. A teacher's own come first.
  const courses = useAllCoursesState(true);
  const ready = cohorts !== null && courses !== null;
  const cohortName = (id: string) => cohorts?.find((c) => c.id === id)?.name ?? '';
  const theirs = (c: { managerUids: string[] }) => (isAdmin || c.managerUids.includes(uid) ? 0 : 1);
  return {
    ready,
    options: (courses ?? [])
      .filter((c) => c.effectiveActive)
      .map((c) => ({ id: c.id, name: c.name, cohortName: cohortName(c.cohortId), order: theirs(c) }))
      .sort((a, b) => a.order - b.order || a.cohortName.localeCompare(b.cohortName) || a.name.localeCompare(b.name))
      .map(({ order: _order, ...c }) => c),
  };
}

export interface CourseChoice {
  options: CourseOption[];
  /** Both the courses and their cohorts have answered. Until then, "no courses" is not known. */
  ready: boolean;
  /** Those ticked, of the courses there are to tick. */
  ids: string[];
  /** A course ticked here has since been archived. */
  lost: boolean;
  set: (ids: string[]) => void;
}

/**
 * The courses ticked on a form. ONLY WHAT THE LIST SHOWS IS CHOSEN: a course
 * archived under an open form leaves the list, where nobody could untick it,
 * so it leaves the choice with it, and the form says so.
 */
export function useCourseChoice(isAdmin: boolean, uid: string): CourseChoice {
  const { options, ready } = useCourseOptions(isAdmin, uid);
  const [ticked, setTicked] = useState<string[]>([]);
  const ids = ready ? ticked.filter((id) => options.some((c) => c.id === id)) : ticked;
  return { options, ready, ids, lost: ready && ids.length < ticked.length, set: setTicked };
}
