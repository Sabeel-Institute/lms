import { collection, getDocsFromServer, query, where } from 'firebase/firestore';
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
 *
 * FROM THE SERVER. With the connection gone `getDocs` answers from what this
 * device happens to hold, which read as "nothing is still open"; this fails
 * instead, and the question says it could not be checked.
 */
export async function readClassContents(courseId: string, today: string): Promise<ClassContents> {
  const within = (name: string) => getDocsFromServer(query(collection(db, name), where('courseId', '==', courseId)));
  const [sessionDocs, courseworkDocs, recordings, given, handouts] = await Promise.all([
    within(COLLECTIONS.sessions),
    within(COLLECTIONS.coursework),
    within(COLLECTIONS.recordings),
    within(COLLECTIONS.givenRecordings),
    within(COLLECTIONS.handouts),
  ]);
  const sessions = sessionDocs.docs.map((d) => read('sessions', d));
  return {
    open: stillOpenInClass({ sessions, coursework: courseworkDocs.docs.map((d) => read('coursework', d)) }, today),
    empty:
      courseworkDocs.empty &&
      recordings.empty &&
      given.empty &&
      handouts.empty &&
      sessions.every((s) => s.attendanceSubmittedAt === null && s.recordingId === null),
  };
}
