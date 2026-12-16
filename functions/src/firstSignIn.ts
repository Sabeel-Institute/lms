import { logger } from 'firebase-functions/v2';
import { getFirestore } from 'firebase-admin/firestore';
import { COLLECTIONS, type AuditEntryDoc, type StudentDoc } from '@sabeel/shared';
import { requireStudent } from './guards';
import { reportedCall } from './reported';

/**
 * The first time a student signs in: the time on their record, and a line in
 * their history, together or not at all.
 *
 * NOT IN THE BLOCKING SIGN-IN PATH. Identity Platform gives a blocking
 * function seven seconds, cold start included, and fails the sign-in if it
 * does not answer; awaiting Firestore there risked locking a student out over
 * a note about them. The app records it just after sign-in through
 * `recordFirstSignIn`, best-effort; a miss is recorded at their next launch.
 */
export async function noteFirstSignIn(uid: string, now = Date.now()): Promise<void> {
  const db = getFirestore();
  const ref = db.collection(COLLECTIONS.students).doc(uid);
  try {
    // Read outside the transaction: every sign-in after the first stops here.
    if ((await ref.get()).data()?.firstSignedInAt !== undefined) return;
    await db.runTransaction(async (tx) => {
      const student = (await tx.get(ref)).data() as StudentDoc | undefined;
      if (!student || student.firstSignedInAt !== undefined) return;
      tx.update(ref, { firstSignedInAt: now });
      const entry: AuditEntryDoc = {
        at: now,
        actorUid: uid,
        actorRole: 'student',
        action: 'firstSignIn',
        courseId: null,
        targets: { studentUid: uid },
        names: { [uid]: student.displayName },
      };
      tx.create(db.collection(COLLECTIONS.auditLog).doc(), entry);
    });
  } catch (e) {
    logger.error('First sign-in not recorded', { uid, error: e instanceof Error ? e.message : String(e) });
  }
}

/**
 * A signed-in student records their first sign-in, off the auth blocking path.
 * Idempotent: once the record has the time, this is a single read and a no-op.
 */
export const recordFirstSignIn = reportedCall(async (req) => {
  const uid = requireStudent(req);
  await noteFirstSignIn(uid);
  return {};
});
