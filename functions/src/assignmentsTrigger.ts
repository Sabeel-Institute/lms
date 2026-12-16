import './setup';
import { onDocumentWritten } from 'firebase-functions/v2/firestore';
import { getFirestore } from 'firebase-admin/firestore';
import { COLLECTIONS, type SessionDoc } from '@sabeel/shared';
import { applyRecordingFanout, applySessionFanout } from './assignmentsFanout';
import { reconcileAttendanceRecords } from './attendanceMirror';
import { reportError } from './sentry';
import { SENTRY_DSN } from './reported';

/**
 * Obligations are attendance-driven, and the two facts that decide them live on
 * two documents: the recording (is it published?) and the session (attendance +
 * due date). So two triggers converge on the same `reconcileSessionAssignments`.
 *
 * A session write also has a second consequence: each student's own copy of
 * their attendance mark. Both derivations hang off the same event and both read
 * stored truth, so they are called in sequence from one binding rather than
 * given a trigger each — two triggers on one document would double the
 * invocations to no benefit and could interleave.
 *
 * The decision logic lives in `assignmentsFanout` and `attendanceMirror` so it
 * can be tested directly against the emulator; these are only the bindings.
 * Everything here is idempotent and writes only `assignments` and
 * `attendanceRecords`, so nothing can trigger itself. Both triggers retry: a
 * transient failure with the v2 default of no retry left obligations or a
 * student's own mark stale until the document happened to change again.
 */

export const onRecordingWritten = onDocumentWritten(
  { document: `${COLLECTIONS.recordings}/{recordingId}`, secrets: [SENTRY_DSN], retry: true },
  async (event) => {
    try {
      // The id is all it needs: the fanout re-reads the recording itself, so a
      // redelivered or out-of-order event cannot act on a stale snapshot.
      await applyRecordingFanout(getFirestore(), event.params.recordingId);
    } catch (e) {
      await reportError(e, { source: 'onRecordingWritten' });
      throw e;
    }
  },
);

export const onSessionWritten = onDocumentWritten(
  { document: `${COLLECTIONS.sessions}/{sessionId}`, secrets: [SENTRY_DSN], retry: true },
  async (event) => {
    try {
      const db = getFirestore();
      await applySessionFanout(
        db,
        event.params.sessionId,
        event.data?.before.data() as SessionDoc | undefined,
        event.data?.after.data() as SessionDoc | undefined,
      );
      // The reconcile reads the stored session inside its own transaction,
      // never this event's payload: delivery is at-least-once and unordered.
      await reconcileAttendanceRecords(db, event.params.sessionId);
    } catch (e) {
      await reportError(e, { source: 'onSessionWritten' });
      throw e;
    }
  },
);
