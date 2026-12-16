import { type Firestore } from 'firebase-admin/firestore';
import {
  COLLECTIONS,
  attendanceRecordId,
  type AttendanceRecordDoc,
  type SessionDoc,
} from '@sabeel/shared';

/**
 * The one place `attendanceRecords` documents are written.
 *
 * Attendance is a MAP on the session document, and `/sessions` is staff-only
 * because the map holds the whole roster. Firestore security is per-document —
 * there is no rule that reveals one key of a map to the student it belongs to
 * and hides the rest — so the only way to show a student their own mark is to
 * give them a document that contains it and nothing else. This module projects
 * the session's map onto one such document per student.
 *
 * The session stays canonical. This is reconciled FROM it, never the reverse,
 * and like the assignment fan-out it reads stored truth rather than an event
 * payload, so it converges whatever order the triggers arrive in and whoever
 * wrote the session (callable, seed script or test). It writes only
 * `attendanceRecords`, so it cannot re-trigger `onSessionWritten`.
 *
 * ONE TRANSACTION reads the session and its existing rows, then writes the
 * projection. Two reconciles of one session at once — the session trigger
 * after one submission and the callable's own reconcile after clearing
 * attendance — could otherwise each read, then write in the opposite order,
 * restoring marks the newer call had just removed. The session is never taken
 * from a caller's snapshot, and both sides of the diff are read in the same
 * transaction; a roster is far inside a transaction's 500 writes.
 */

/**
 * Reconcile one session's attendance projections to its submitted snapshot.
 *
 * Until attendance is submitted the target is empty, so a session whose marks
 * are still being edited shows a student nothing — the same gate that stops the
 * assignment fan-out running early. Rows for students no longer in the snapshot
 * (unenrolled, or corrected out of it) are DELETED rather than deactivated:
 * unlike an assignment, an attendance mark carries no history worth keeping once
 * the session says it never happened, and a stale row would contradict the
 * staff-facing report.
 */
export async function reconcileAttendanceRecords(
  db: Firestore,
  sessionId: string,
): Promise<void> {
  await db.runTransaction(async (tx) => {
    const session = (
      await tx.get(db.collection(COLLECTIONS.sessions).doc(sessionId))
    ).data() as SessionDoc | undefined;
    const submittedAt = session?.attendanceSubmittedAt ?? null;
    const target = session && submittedAt !== null ? session.attendance : {};

    const existing = await tx.get(
      db.collection(COLLECTIONS.attendanceRecords).where('sessionId', '==', sessionId),
    );
    const byUid = new Map(
      existing.docs.map((d) => [(d.data() as AttendanceRecordDoc).studentUid, d]),
    );

    for (const d of existing.docs) {
      const uid = (d.data() as AttendanceRecordDoc).studentUid;
      if (!Object.hasOwn(target, uid)) tx.delete(d.ref);
    }
    if (!session || submittedAt === null) return;

    for (const [studentUid, status] of Object.entries(target)) {
      const doc: AttendanceRecordDoc = {
        studentUid,
        sessionId,
        courseId: session.courseId,
        cohortId: session.cohortId,
        date: session.date,
        title: session.title,
        status,
        submittedAt,
      };
      const prior = byUid.get(studentUid)?.data() as AttendanceRecordDoc | undefined;
      if (
        prior &&
        prior.courseId === doc.courseId &&
        prior.cohortId === doc.cohortId &&
        prior.date === doc.date &&
        prior.title === doc.title &&
        prior.status === doc.status &&
        prior.submittedAt === doc.submittedAt
      ) {
        continue;
      }
      tx.set(
        db.collection(COLLECTIONS.attendanceRecords).doc(attendanceRecordId(studentUid, sessionId)),
        doc,
      );
    }
  });
}
