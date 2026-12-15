import { logger } from 'firebase-functions/v2';
import { getFirestore } from 'firebase-admin/firestore';
import { COLLECTIONS, type AuditEntryDoc, type StudentDoc } from '@sabeel/shared';

/**
 * The first time a student signs in: the time on their record, and a line in
 * their history, together or not at all.
 *
 * NEVER THE REASON A SIGN-IN FAILS. Firebase refuses the sign-in when this
 * blocking function throws, and a student locked out because a note about them
 * could not be written is far worse than a note written at their second
 * sign-in, which is what happens instead.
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
