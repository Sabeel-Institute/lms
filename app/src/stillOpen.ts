import { collection, getDocs, query, where } from 'firebase/firestore';
import { COLLECTIONS, stillOpenInClass, type StillOpen } from '@sabeel/shared';
import { db } from './firebase';
import { read } from './documents';

export interface ClassContents {
  open: StillOpen;
  /** Nothing but settings, enrolments and sessions nobody took attendance in: it may be deleted. */
  empty: boolean;
}

/**
 * What a class holds, read once for the question Archive and Delete ask.
 * `empty` is the rule `deleteCourse` holds it to; the server decides.
 */
export async function readClassContents(courseId: string, today: string): Promise<ClassContents> {
  const within = (name: string) => getDocs(query(collection(db, name), where('courseId', '==', courseId)));
  const [sessionDocs, courseworkDocs, tallies, recordings, assignments, given, handouts] = await Promise.all([
    within(COLLECTIONS.sessions),
    within(COLLECTIONS.coursework),
    within(COLLECTIONS.courseworkTallies),
    within(COLLECTIONS.recordings),
    within(COLLECTIONS.assignments),
    within(COLLECTIONS.givenRecordings),
    within(COLLECTIONS.handouts),
  ]);
  const sessions = sessionDocs.docs.map((d) => read('sessions', d));
  return {
    open: stillOpenInClass(
      {
        sessions,
        coursework: courseworkDocs.docs.map((d) => ({ id: d.id, ...read('coursework', d) })),
        tallies: new Map(tallies.docs.map((d) => [d.id, read('courseworkTallies', d)])),
        assignments: assignments.docs.map((d) => read('assignments', d)),
        given: given.docs.map((d) => read('givenRecordings', d)),
        published: new Set(recordings.docs.filter((d) => read('recordings', d).status === 'published').map((d) => d.id)),
      },
      today,
    ),
    empty:
      courseworkDocs.empty &&
      recordings.empty &&
      given.empty &&
      handouts.empty &&
      sessions.every((s) => s.attendanceSubmittedAt === null && s.recordingId === null),
  };
}
