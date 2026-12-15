import type { Firestore } from 'firebase-admin/firestore';
import { COLLECTIONS, newHandoutMessage, type CourseDoc, type EnrollmentDoc, type HandoutDoc } from '@sabeel/shared';
import { notifyOnce } from './notify';
import { sendAll } from './notifyCoursework';

/**
 * A handout was posted: everyone in the class now, once each. Best effort,
 * like every message: the handout is posted whether or not a phone hears it.
 */
export async function notifyHandoutPosted(db: Firestore, handoutId: string): Promise<number> {
  const handout = (await db.collection(COLLECTIONS.handouts).doc(handoutId).get()).data() as HandoutDoc | undefined;
  if (!handout) return 0;
  const course = (await db.collection(COLLECTIONS.courses).doc(handout.courseId).get()).data() as CourseDoc | undefined;
  if (!course?.effectiveActive) return 0;
  const enrolled = await db
    .collection(COLLECTIONS.enrollments)
    .where('courseId', '==', handout.courseId)
    .where('active', '==', true)
    .get();
  const message = newHandoutMessage(course.name, handout.title, handoutId);
  return sendAll(
    enrolled.docs.map((e) => {
      const uid = (e.data() as EnrollmentDoc).studentUid;
      return { uid, what: `handoutPosted ${uid} ${handoutId}`, send: () => notifyOnce(db, uid, 'handoutPosted', handoutId, message) };
    }),
  );
}
