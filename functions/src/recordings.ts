import { HttpsError, type CallableRequest } from 'firebase-functions/v2/https';
import { auditedCall } from './audited';
import { getFirestore, type DocumentReference, type Transaction } from 'firebase-admin/firestore';
import {
  COLLECTIONS,
  INSTITUTE_TIMEZONE,
  canTransition,
  deriveDurationSec,
  hasLedger,
  isDiscardable,
  isPlayable,
  itemLabel,
  publishBlockers,
  todayInZone,
  type AttachmentFile,
  type MediaEdit,
  type MediaMap,
  type MediaVersion,
  type RecordingDoc,
  type RecordingSource,
  type RecordingStatus,
  type SessionDoc,
} from '@sabeel/shared';
import { isAdminCaller, requireAdmin, requireCourseScope } from './guards';
import { MEDIA_WRITE_SECRETS } from './mediaStore';
import { abortUpload } from './uploads';
import { writeItem } from './mediaWrite';
import { own } from './own';
import { reportError } from './sentry';
import { letGo } from './attachments';
import { finishCourseDelete, syncCourseNameToStudents } from './courses';
import { reconcileStudentCoursework } from './coursework';

// ---------------------------------------------------------------- create --

export interface CreateRecordingInput {
  sessionId: string;
}

export function validateCreateRecording(data: unknown): CreateRecordingInput {
  const d = data as Partial<CreateRecordingInput> | null;
  if (typeof d?.sessionId !== 'string' || !d.sessionId) {
    throw new HttpsError('invalid-argument', 'sessionId is required.');
  }
  return { sessionId: d.sessionId };
}

/**
 * Create the draft recording for a session, BEFORE any audio exists.
 *
 * This ordering is what makes the upload safe: course scope is checked here,
 * server-side, and the client is handed an id it may then write audio to. The
 * meeting metadata (title/date/due/notes) lives on the session; the recording is
 * pure media. Refuses a session that already has a recording (0..1), and links
 * both directions (recording.sessionId + session.recordingId).
 */
export async function createRecordingDraft(callerUid: string, input: CreateRecordingInput) {
  const db = getFirestore();
  const sessionRef = db.collection(COLLECTIONS.sessions).doc(input.sessionId);
  const ref = db.collection(COLLECTIONS.recordings).doc();
  await db.runTransaction((tx) => draftInTransaction(tx, sessionRef, ref, callerUid, 'manual'));
  return { id: ref.id };
}

/**
 * Create the session's draft recording inside a caller's transaction, after
 * the reads every creator needs. Shared by the upload path and the Zoom import,
 * which has to claim its file in the same transaction.
 *
 * ONE SESSION, ONE RECORDING — held by the transaction, not by a read above
 * the write. Two calls in the same window (a double tap on Upload, a Zoom
 * import racing a manual one) both read "no recording yet", both created a
 * draft, and the session pointed at whichever link landed last: the other
 * draft sat orphaned in the library, publishable, never cascaded by a session
 * delete, and its fan-out reconciled the session's OTHER recording.
 */
export async function draftInTransaction(
  tx: Transaction,
  sessionRef: DocumentReference,
  ref: DocumentReference,
  callerUid: string,
  source: RecordingSource,
): Promise<RecordingDoc> {
  const db = getFirestore();
  const sessionSnap = await tx.get(sessionRef);
  if (!sessionSnap.exists) throw new HttpsError('not-found', 'No such session.');
  const session = sessionSnap.data() as SessionDoc;
  // A pointer to a recording that no longer exists is no recording: a delete
  // that cleared the document but not the pointer wedged the session behind
  // this refusal. Read inside the transaction, so a recording being created for
  // this session at the same moment is still seen.
  if (
    session.recordingId &&
    (await tx.get(db.collection(COLLECTIONS.recordings).doc(session.recordingId))).exists
  ) {
    throw new HttpsError('failed-precondition', 'This session already has a recording.');
  }
  // "This class was not recorded" and a recording cannot both be true: the
  // flag takes the session's recording rows off the work queue, so a draft
  // under it would sit where nobody looks. `updateSession` refuses the flag on
  // a session with a recording, so the two never disagree in a stored document.
  if (session.notRecorded) {
    throw new HttpsError(
      'failed-precondition',
      'This session is marked as not recorded. Un-mark it first.',
    );
  }
  const doc: RecordingDoc = {
    sessionId: sessionRef.id,
    courseId: session.courseId,
    cohortId: session.cohortId,
    title: session.title,
    notes: session.notes,
    date: session.date,
    status: 'draft',
    source,
    media: {},
    defaultVersion: 'audio',
    durationSec: null,
    createdAt: Date.now(),
    createdBy: callerUid,
    updatedAt: Date.now(),
  };
  tx.set(ref, doc);
  tx.update(sessionRef, { recordingId: ref.id, updatedAt: Date.now() });
  return doc;
}

export const createRecording = auditedCall('createRecording', async (req, audit) => {
  const input = validateCreateRecording(req.data);
  const db = getFirestore();
  const sessionSnap = await db.collection(COLLECTIONS.sessions).doc(input.sessionId).get();
  if (!sessionSnap.exists) throw new HttpsError('not-found', 'No such session.');
  const courseId = (sessionSnap.data() as SessionDoc).courseId;
  const uid = await requireCourseScope(req, courseId);
  audit.courseId = courseId;
  audit.targets = { sessionId: input.sessionId };
  return createRecordingDraft(uid, input);
});

// ---------------------------------------------------------------- media --

// ---------------------------------------------------------------- status --

export interface SetStatusInput {
  recordingId: string;
  status: RecordingStatus;
  attentionReason?: string;
}

const STATUSES: RecordingStatus[] = [
  'draft',
  'published',
  'archived',
  'unpublished',
  'needsAttention',
];

export function validateSetStatus(data: unknown): SetStatusInput {
  const d = data as Partial<SetStatusInput> | null;
  if (typeof d?.recordingId !== 'string' || !d.recordingId) {
    throw new HttpsError('invalid-argument', 'recordingId is required.');
  }
  if (!STATUSES.includes(d.status as RecordingStatus)) {
    throw new HttpsError('invalid-argument', 'Unknown status.');
  }
  return {
    recordingId: d.recordingId,
    status: d.status as RecordingStatus,
    attentionReason: typeof d.attentionReason === 'string' ? d.attentionReason : undefined,
  };
}

/**
 * Move a recording through its lifecycle, refusing anything the state machine
 * does not draw — and refusing to publish something that is not ready.
 *
 * Both checks live here rather than in the UI, because the UI hiding a button is
 * convenience and this is the boundary.
 */
export async function applyRecordingStatus(input: SetStatusInput) {
  const db = getFirestore();
  const ref = db.collection(COLLECTIONS.recordings).doc(input.recordingId);
  /*
   * ONE TRANSACTION over the state checked and the state written. A plain
   * read then update let an upload finish, a file be removed, or another
   * status change land between them: a recording that had just become
   * unplayable was still published from the stale snapshot, and a concurrent
   * unpublish or archive could be overwritten by the transition it raced.
   */
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new HttpsError('not-found', 'No such recording.');
    const current = snap.data() as RecordingDoc;

    if (!canTransition(current.status, input.status)) {
      throw new HttpsError(
        'failed-precondition',
        `A ${current.status} recording cannot become ${input.status}.`,
      );
    }

    if (input.status === 'published') {
      const blockers = publishBlockers({ ...current, status: current.status });
      if (blockers.length > 0) {
        throw new HttpsError('failed-precondition', `Not ready to publish: ${blockers.join(', ')}.`);
      }
      // Publishing onto a session whose deadline has gone would grant the excused
      // a recording that closed before it existed — an obligation nobody can
      // fulfil and a ledger row nobody can clear. The deadline lives on the
      // session, so it is read here rather than in the pure publishBlockers.
      const session = (
        await tx.get(db.collection(COLLECTIONS.sessions).doc(current.sessionId))
      ).data() as SessionDoc | undefined;
      if (!session) throw new HttpsError('not-found', 'No such session.');
      if (session.dueDate < todayInZone(INSTITUTE_TIMEZONE)) {
        throw new HttpsError(
          'failed-precondition',
          "This session's due date has passed. Move it before publishing, or the students you excused will not be able to open it.",
        );
      }
    }

    const now = Date.now();
    const update: Record<string, unknown> = { status: input.status, updatedAt: now };
    if (input.status === 'published' && !current.publishedAt) update.publishedAt = now;
    if (input.status === 'needsAttention') update.attentionReason = input.attentionReason ?? '';
    tx.update(ref, update);
    return { recordingId: input.recordingId, status: input.status };
  });
}

export const setRecordingStatus = auditedCall('setRecordingStatus', async (req, audit) => {
  const input = validateSetStatus(req.data);
  const rec = await getFirestore().collection(COLLECTIONS.recordings).doc(input.recordingId).get();
  if (!rec.exists) throw new HttpsError('not-found', 'No such recording.');
  const courseId = (rec.data() as RecordingDoc).courseId;
  await requireCourseScope(req, courseId);
  audit.courseId = courseId;
  audit.detail = { status: input.status };
  return applyRecordingStatus(input);
});

// ---------------------------------------------------------- remove media --

/**
 * Remove one file from a recording.
 *
 * A FILE STUDENTS NEVER SAW — still uploading, still copying, or failed — can
 * go from a recording in any state: that is an upload being cancelled or a
 * failed import being cleared, and nothing anyone played disappears. An upload
 * in flight is aborted with it.
 *
 * A READY file follows the recording. A draft never published is its makers'
 * to correct. A live recording's are never removed — hidden instead, so
 * nothing a student is part-way through vanishes. One that has ever been
 * published is an admin's to clear out, for storage, whatever its status now:
 * published → unpublished → draft is a manager's path, and it made a file
 * students had played that manager's to delete. Asked of the collections as
 * well as the record, as deleting a whole recording is (`hasRecordingHistory`).
 * The object goes, the item goes, and a Zoom file's claim goes, so it can be
 * imported again.
 */
/**
 * The id a file's queued deletion is kept under. An item's id is unique in its
 * recording only: every recording copied from the old app holds 'audio1', so
 * two deleted together wrote one record, and the file of the first to clear it
 * was named by nothing the sweep could find.
 */
const deletionId = (recordingId: string, itemId: string) => `${recordingId}_${itemId}`;

export async function removeMedia(recordingId: string, itemId: string, asAdmin = false) {
  const db = getFirestore();
  const ref = db.collection(COLLECTIONS.recordings).doc(recordingId);
  // History only grows, and none is made for a recording students cannot see,
  // so asking before the transaction is enough.
  const played = !asAdmin && (await hasRecordingHistory(recordingId));
  const removed = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new HttpsError('not-found', 'No such recording.');
    const rec = snap.data() as RecordingDoc;
    const item = own(rec.media, itemId);
    if (!item) throw new HttpsError('not-found', 'No such file on that recording.');
    if (item.status === 'ready') {
      if (rec.status === 'published') {
        throw new HttpsError('failed-precondition', 'A published recording’s files are hidden, not removed. Hide it, or unpublish first.');
      }
      if (!asAdmin && (hasLedger(rec) || played)) {
        throw new HttpsError('permission-denied', 'Only an admin can remove a file from a recording that has been published.');
      }
    }
    writeItem(tx, ref, rec, itemId, null);
    if (item.zoom) tx.delete(db.collection(COLLECTIONS.zoomImports).doc(item.zoom.fileId));
    // The bytes are named by a queued deletion in the same transaction as the
    // item goes. A store failure after the commit then leaves the file for the
    // daily sweep instead of orphaning it with nothing naming it, and the
    // callable returns so its audit row is written.
    const file: AttachmentFile = {
      id: deletionId(recordingId, itemId),
      name: itemLabel(item),
      contentType: item.contentType as AttachmentFile['contentType'],
      sizeBytes: item.sizeBytes ?? 0,
      durationSec: item.durationSec,
      storageKey: item.storageKey,
      addedAt: item.addedAt,
    };
    return { clear: letGo(tx, rec.courseId, [file]) };
  });
  // Aborting a multipart upload can fail independently of the stored object;
  // whichever fails is reported, and neither prevents the other.
  try {
    await abortUpload(itemId);
  } catch (e) {
    await reportError(e, { source: 'removeMedia:abortUpload' });
  }
  await removed.clear();
  return { recordingId, itemId };
}

export const removeRecordingMedia = auditedCall('removeRecordingMedia', async (req, audit) => {
  const d = req.data as { recordingId?: unknown; itemId?: unknown };
  if (typeof d?.recordingId !== 'string' || !d.recordingId) {
    throw new HttpsError('invalid-argument', 'recordingId is required.');
  }
  if (typeof d.itemId !== 'string' || !d.itemId) {
    throw new HttpsError('invalid-argument', 'itemId is required.');
  }
  const rec = await getFirestore().collection(COLLECTIONS.recordings).doc(d.recordingId).get();
  if (!rec.exists) throw new HttpsError('not-found', 'No such recording.');
  const courseId = (rec.data() as RecordingDoc).courseId;
  await requireCourseScope(req, courseId);
  audit.courseId = courseId;
  audit.detail = { itemId: d.itemId };
  return removeMedia(d.recordingId, d.itemId, isAdminCaller(req));
}, MEDIA_WRITE_SECRETS);

// ------------------------------------------------------------ edit media --

const VERSIONS: MediaVersion[] = ['speaker', 'slides', 'audio', 'video'];

export function validateMediaEdit(data: unknown): { recordingId: string; edit: MediaEdit } {
  const d = data as { recordingId?: unknown; op?: unknown; itemId?: unknown; part?: unknown; version?: unknown } | null;
  if (typeof d?.recordingId !== 'string' || !d.recordingId) {
    throw new HttpsError('invalid-argument', 'recordingId is required.');
  }
  const recordingId = d.recordingId;
  if (d.op === 'hide' || d.op === 'show') {
    if (typeof d.itemId !== 'string' || !d.itemId) throw new HttpsError('invalid-argument', 'itemId is required.');
    return { recordingId, edit: { op: d.op, itemId: d.itemId } };
  }
  if (d.op === 'moveUp' || d.op === 'moveDown') {
    if (typeof d.part !== 'number' || !Number.isInteger(d.part) || d.part < 1) {
      throw new HttpsError('invalid-argument', 'part must be a part number.');
    }
    return { recordingId, edit: { op: d.op, part: d.part } };
  }
  if (d.op === 'defaultVersion') {
    if (!VERSIONS.includes(d.version as MediaVersion)) throw new HttpsError('invalid-argument', 'Unknown version.');
    return { recordingId, edit: { op: d.op, version: d.version as MediaVersion } };
  }
  throw new HttpsError('invalid-argument', 'Unknown edit.');
}

/**
 * Hide or show a file, move a part, or set the version students start on.
 *
 * Allowed in every state, live included: none of these changes a file, and
 * each is how a published recording is corrected without taking it down —
 * the second half that was in another meeting moved into place, a bad camera
 * angle hidden. Audited, like every change to what students are given.
 *
 * ONE THING IS REFUSED: hiding the last file a student could play in a
 * published recording. Students would keep a recording, a deadline and an
 * obligation, and be given nothing to play; unpublishing says what is meant.
 */
export async function applyMediaEdit(recordingId: string, edit: MediaEdit) {
  const db = getFirestore();
  const ref = db.collection(COLLECTIONS.recordings).doc(recordingId);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new HttpsError('not-found', 'No such recording.');
    const rec = snap.data() as RecordingDoc;
    const media: MediaMap = { ...rec.media };
    if (edit.op === 'hide' || edit.op === 'show') {
      const item = own(media, edit.itemId);
      if (!item) throw new HttpsError('not-found', 'No such file on that recording.');
      media[edit.itemId] = { ...item, hidden: edit.op === 'hide' };
      if (rec.status === 'published' && !Object.values(media).some(isPlayable)) {
        throw new HttpsError(
          'failed-precondition',
          'That is the last file students can play. Unpublish the recording instead.',
        );
      }
    } else if (edit.op === 'moveUp' || edit.op === 'moveDown') {
      const parts = [...new Set(Object.values(media).map((i) => i.part))].sort((a, b) => a - b);
      const at = parts.indexOf(edit.part);
      const other = parts[edit.op === 'moveUp' ? at - 1 : at + 1];
      if (at < 0 || other === undefined) throw new HttpsError('failed-precondition', 'That part cannot move that way.');
      const swap = (part: number) => (part === edit.part ? other : part === other ? edit.part : part);
      for (const [id, item] of Object.entries(media)) media[id] = { ...item, part: swap(item.part) };
    } else if (edit.op === 'defaultVersion') {
      tx.update(ref, { defaultVersion: edit.version, updatedAt: Date.now() });
      return;
    }
    tx.update(ref, { media, durationSec: deriveDurationSec(media), updatedAt: Date.now() });
  });
  return { recordingId };
}

export const editRecordingMedia = auditedCall('editRecordingMedia', async (req, audit) => {
  const { recordingId, edit } = validateMediaEdit(req.data);
  const rec = await getFirestore().collection(COLLECTIONS.recordings).doc(recordingId).get();
  if (!rec.exists) throw new HttpsError('not-found', 'No such recording.');
  const courseId = (rec.data() as RecordingDoc).courseId;
  await requireCourseScope(req, courseId);
  audit.courseId = courseId;
  audit.detail = { ...edit };
  return applyMediaEdit(recordingId, edit);
});

// Everything that references a recording by id, so a permanent delete leaves no
// orphans. All are keyed on a `recordingId` field (single-field equality → no
// composite index needed).
export const RECORDING_DEPENDENTS = [
  COLLECTIONS.assignments,
  COLLECTIONS.completions,
  COLLECTIONS.completionEvents,
  COLLECTIONS.listeningProgress,
  COLLECTIONS.bookmarks,
  COLLECTIONS.completionOverrides,
] as const;

/**
 * Whether anything at all points at this recording — asked of the DATA.
 *
 * `isEmptyDraft` is a proxy for "there is nothing here to destroy", and the
 * proxy is only sound for a recording that was NEVER published. It is not sound
 * for one that was: `published → unpublished → draft` is a legal pair of
 * transitions, `removeMedia` accepts a draft and empties its media, and the
 * recording is then indistinguishable by shape from one created five minutes
 * ago — while every assignment, completion, listening-progress row and override
 * from its term is still sitting there. Four course-scoped calls in a row turned
 * a manager into an admin for the one irreversible act in the product.
 *
 * So the gate asks the collections instead. One document from each is enough,
 * and the cost is only paid on the delete path.
 */
async function hasRecordingHistory(recordingId: string): Promise<boolean> {
  const db = getFirestore();
  const probes = await Promise.all(
    RECORDING_DEPENDENTS.map((coll) =>
      db.collection(coll).where('recordingId', '==', recordingId).limit(1).get(),
    ),
  );
  return probes.some((q) => !q.empty);
}

/**
 * The authorization for permanently deleting a recording, in one place.
 *
 * ADMIN-ONLY BECAUSE IT DESTROYS LISTENING HISTORY — the invariant in
 * `CLAUDE.md` and the manual. The single exception is a draft that has none:
 * whoever had the course scope to create it may discard it, which is what lets
 * a manager clean up their own failed upload rather than leaving an unusable
 * draft parked on the session until an admin appears.
 *
 * `applyDeleteRecording` itself authorizes NOTHING — it is the cascade, and
 * `deleteSession` calls it too. That path is gated by `requireAdmin` at its own
 * entry rather than by this function, because deleting a session destroys the
 * class's attendance for that day as well; it used to check course scope alone,
 * which made deleting the SESSION a way past everything below.
 */
export async function requireDeleteRights(
  req: CallableRequest,
  rec: RecordingDoc,
  recordingId: string,
): Promise<void> {
  // AUTHORIZE FIRST, THEN PROBE. Course scope is the floor either way — an admin
  // passes it without a read — so checking it up front means a manager acting on
  // a class that is not theirs is refused before five collection queries are
  // spent finding out whether the recording had history.
  await requireCourseScope(req, rec.courseId);
  // `isDiscardable` is the same question the CLIENT asks, so the button it
  // offers and the words on the confirmation match what happens here. The
  // collection probe is still the authority: it also covers a recording written
  // before `publishedAt` existed, and anything that put a dependent row there by
  // another route.
  if (isDiscardable(rec) && !(await hasRecordingHistory(recordingId))) return;
  requireAdmin(req);
}

/**
 * PERMANENTLY delete a recording — the one destructive path (everything else is
 * archive/unpublish, which is reversible). Reclaiming storage is the only real
 * reason to reach for it. Refuses a live (published) recording: unpublish or
 * archive first, so a delete can never silently pull a recording out from under
 * students mid-term. Cascades so no assignment/completion/progress/override doc
 * is left pointing at a recording that no longer exists.
 */
/** Every row pointing at a recording, cleared in batches; returns how many. */
async function clearRecordingDependents(recordingId: string): Promise<number> {
  const db = getFirestore();
  let cleared = 0;
  for (const coll of [...RECORDING_DEPENDENTS, COLLECTIONS.givenRecordings]) {
    const q = await db.collection(coll).where('recordingId', '==', recordingId).get();
    for (let i = 0; i < q.docs.length; i += 400) {
      const batch = db.batch();
      for (const doc of q.docs.slice(i, i + 400)) batch.delete(doc.ref);
      await batch.commit();
    }
    cleared += q.docs.length;
  }
  return cleared;
}

/** Retry the work a committed write could not finish; daily sweep. */
export async function sweepCleanupTasks(): Promise<number> {
  const db = getFirestore();
  const tasks = await db.collection(COLLECTIONS.cleanupTasks).get();
  let done = 0;
  for (const doc of tasks.docs) {
    const task = doc.data() as {
      recordingId?: unknown;
      deleteCourse?: { courseId?: unknown };
      syncCourseName?: { courseId?: unknown };
      reconcileCoursework?: { courseId?: unknown; studentUid?: unknown };
    };
    try {
      if (typeof task.recordingId === 'string' && task.recordingId) {
        await clearRecordingDependents(task.recordingId);
      } else if (typeof task.deleteCourse?.courseId === 'string') {
        await finishCourseDelete(task.deleteCourse.courseId);
      } else if (typeof task.syncCourseName?.courseId === 'string') {
        await syncCourseNameToStudents(task.syncCourseName.courseId);
      } else if (
        typeof task.reconcileCoursework?.courseId === 'string' &&
        typeof task.reconcileCoursework?.studentUid === 'string'
      ) {
        await reconcileStudentCoursework(task.reconcileCoursework.courseId, task.reconcileCoursework.studentUid);
      }
      await doc.ref.delete();
      done += 1;
    } catch (e) {
      await reportError(e, { source: 'sweepCleanupTasks' });
    }
  }
  return done;
}

export async function applyDeleteRecording(
  recordingId: string,
  { ifEmpty = false, requireHistoryFree = false }: { ifEmpty?: boolean; requireHistoryFree?: boolean } = {},
): Promise<{ recordingId: string; courseId: string; deleted: boolean }> {
  const db = getFirestore();
  const ref = db.collection(COLLECTIONS.recordings).doc(recordingId);
  const snap = await ref.get();
  if (!snap.exists) throw new HttpsError('not-found', 'No such recording.');
  const rec = snap.data() as RecordingDoc;
  if (rec.status === 'published') {
    throw new HttpsError(
      'failed-precondition',
      'Unpublish or archive a live recording before deleting it permanently.',
    );
  }

  const sessionRef = db.collection(COLLECTIONS.sessions).doc(rec.sessionId);
  const cleanupTask = db.collection(COLLECTIONS.cleanupTasks).doc();
  const plan = await db.runTransaction(async (tx) => {
    const [sessionSnap, recSnap] = await tx.getAll(sessionRef, ref);
    if (!recSnap.exists) throw new HttpsError('not-found', 'No such recording.');
    const current = recSnap.data() as RecordingDoc;
    if (current.status === 'published') {
      throw new HttpsError(
        'failed-precondition',
        'Unpublish or archive a live recording before deleting it permanently.',
      );
    }
    if (ifEmpty || requireHistoryFree) {
      let history = false;
      for (const coll of RECORDING_DEPENDENTS) {
        const q = await tx.get(db.collection(coll).where('recordingId', '==', recordingId).limit(1));
        if (!q.empty) {
          history = true;
          break;
        }
      }
      const stillEmpty = isDiscardable(current) && !history;
      if (!stillEmpty && ifEmpty) return { deleted: false as const, courseId: current.courseId };
      if (!stillEmpty && requireHistoryFree) throw new HttpsError('permission-denied', 'Admin required.');
    }
    const items = Object.values(current.media);
    const files: AttachmentFile[] = items.map((i) => ({
      id: deletionId(recordingId, i.id),
      name: itemLabel(i),
      contentType: i.contentType as AttachmentFile['contentType'],
      sizeBytes: i.sizeBytes ?? 0,
      durationSec: i.durationSec,
      storageKey: i.storageKey,
      addedAt: i.addedAt,
    }));
    tx.set(cleanupTask, { recordingId });
    for (const i of items) {
      if (i.zoom) tx.delete(db.collection(COLLECTIONS.zoomImports).doc((i.zoom as { fileId: string }).fileId));
    }
    tx.delete(ref);
    if (sessionSnap.exists && (sessionSnap.data() as SessionDoc).recordingId === recordingId) {
      tx.update(sessionRef, { recordingId: null, updatedAt: Date.now() });
    }
    const clear = letGo(tx, current.courseId, files);
    return { deleted: true as const, courseId: current.courseId, items, clear };
  });

  if (!plan.deleted) return { recordingId, courseId: plan.courseId, deleted: false };
  // Every upload still in flight is stopped now, including one added while the
  // delete was on its way; its media record is gone with the transaction.
  for (const item of plan.items) {
    try {
      await abortUpload(item.id);
    } catch (e) {
      await reportError(e, { source: 'deleteRecording:abortUpload' });
    }
  }
  await plan.clear();
  // Dependents go now, and the task stays until they have: a failure part-way
  // is finished by the daily sweep, never left orphaned for ever.
  try {
    await clearRecordingDependents(recordingId);
    await cleanupTask.delete();
  } catch (e) {
    await reportError(e, { source: 'deleteRecording:dependents' });
  }
  return { recordingId, courseId: plan.courseId, deleted: true };
}

/**
 * The whole of "delete this recording": decide who may, then destroy it.
 *
 * SEPARATED FROM THE WRAPPER so a test can drive the two together, which is the
 * only way to assert what this actually promises — that a caller who may not
 * delete leaves every listening record exactly where it was. Testing the gate
 * alone proves it throws; it does not prove nothing was destroyed, and the
 * order of those two steps is the whole of the guarantee. Same reasoning as
 * every other core in this file.
 */
export async function applyRecordingDelete(
  req: CallableRequest,
  recordingId: string,
  { ifEmpty = false }: { ifEmpty?: boolean } = {},
): Promise<{ recordingId: string; courseId: string; deleted: boolean }> {
  const snap = await getFirestore().collection(COLLECTIONS.recordings).doc(recordingId).get();
  if (!snap.exists) throw new HttpsError('not-found', 'No such recording.');
  const rec = snap.data() as RecordingDoc;
  /*
   * ONLY IF STILL EMPTY: the cleanup after an upload that did not land throws
   * away the draft that attempt made, and nothing else. Without it the delete
   * fell through to the admin's rights, and an admin's failed upload took a
   * colleague's file, added meanwhile, with the recording.
   */
  if (ifEmpty) {
    await requireCourseScope(req, rec.courseId);
    if (!isDiscardable(rec) || (await hasRecordingHistory(recordingId))) {
      return { recordingId, courseId: rec.courseId, deleted: false };
    }
  }
  await requireDeleteRights(req, rec, recordingId);
  return applyDeleteRecording(recordingId, { ifEmpty, requireHistoryFree: !isAdminCaller(req) });
}

export const deleteRecording = auditedCall('deleteRecording', async (req, audit) => {
  const d = req.data as { recordingId?: unknown; ifEmpty?: unknown };
  if (typeof d?.recordingId !== 'string' || !d.recordingId) {
    throw new HttpsError('invalid-argument', 'recordingId is required.');
  }
  if (d.ifEmpty !== undefined && typeof d.ifEmpty !== 'boolean') {
    throw new HttpsError('invalid-argument', 'ifEmpty is true or false.');
  }
  const res = await applyRecordingDelete(req, d.recordingId, { ifEmpty: d.ifEmpty === true });
  audit.courseId = res.courseId; // recordingId target is auto-picked from req.data
  // Nothing deleted, nothing to record.
  audit.noop = !res.deleted;
  return { recordingId: res.recordingId, deleted: res.deleted };
}, MEDIA_WRITE_SECRETS);
