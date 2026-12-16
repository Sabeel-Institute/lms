import { HttpsError, type CallableRequest } from 'firebase-functions/v2/https';
import { FieldValue, getFirestore, type Transaction } from 'firebase-admin/firestore';
import { fileTypeFromTokenizer } from 'file-type';
import {
  COLLECTIONS,
  INSTITUTE_TIMEZONE,
  MAX_ATTACHMENTS,
  MAX_ATTACHMENT_BYTES,
  MAX_TEACHER_AUDIO_SEC,
  attachmentContentType,
  attachmentKind,
  attachmentProblem,
  canHandIn,
  courseworkFileKey,
  enrollmentId,
  handoutFileKey,
  submissionId,
  todayInZone,
  workFileKey,
  workState,
  type AttachmentContentType,
  type AttachmentFile,
  type AttachmentMap,
  type CourseDoc,
  type CourseworkDoc,
  type DraftDoc,
  type EnrollmentDoc,
  type HandoutDoc,
  type SubmissionDoc,
  type TokenClaims,
} from '@sabeel/shared';
import { auditedCall } from './audited';
import { reportedCall } from './reported';
import { requireCourseScope, requireMember, requireStudent } from './guards';
import { reportError } from './sentry';
import { MEDIA_READ_SECRETS, MEDIA_WRITE_SECRETS, deleteObject, head, signGet, signPut } from './mediaStore';
import { UnreadableMedia, judgeProbe, objectTokenizer, probeObject } from './mediaProbe';
import { own } from './own';

/**
 * Files a teacher puts on an assignment or a handout, and a student's on their
 * work (docs/plans/ASSIGNMENTS.md, step A3). An assignment and a handout take
 * files by one path, `Item`: added while it is written or after, held until it
 * is saved, ten at most, judged by their bytes.
 *
 * Every upload URL is signed by a callable that has already checked who may
 * add the file there, that the work is still open and that the ten-file cap
 * holds; every read link by one that has checked who may see it. And every
 * file is LOOKED AT when it arrives: the type is what the bytes say, not what
 * the name claims, so a video renamed `.m4a` is refused, and a teacher's
 * 15-minute audio limit is measured from the file itself.
 *
 *   start    → an `attachmentUploads` record, and a write-once PUT URL
 *   finalize → size, then the bytes judged against the declared kind, then
 *              the file joins the assignment, the handout or the student's draft
 */

const db = () => getFirestore();
const UPLOAD_URL_TTL_MS = 30 * 60 * 1000;
/** Read links last an hour: long enough to read a worksheet, short enough not to travel. */
const READ_URL_TTL_MS = 60 * 60 * 1000;
const ABANDONED_AFTER_MS = 24 * 60 * 60 * 1000;
/** How long a file held for an item not saved yet waits for its form. */
const HELD_FOR_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_NAME = 200;

/** What a teacher's files sit on: an assignment or a handout. */
interface Item {
  kind: 'coursework' | 'handout';
  id: string;
}

/** What the two have in common, which is all a file needs of them. */
type ItemDoc = Pick<CourseworkDoc, 'courseId' | 'files'>;

/** Each kind's place, the field that names it on the wire and on an upload's record, and its word. */
const ITEM_KINDS = {
  coursework: { collection: COLLECTIONS.coursework, field: 'courseworkId', word: 'assignment', key: courseworkFileKey },
  handout: { collection: COLLECTIONS.handouts, field: 'handoutId', word: 'handout', key: handoutFileKey },
} as const;

/** Where a file goes: an item (a teacher's), or a student's own work on an assignment. */
export type AttachmentTarget = Item['kind'] | 'work';

/** Server-only record of an attachment on its way in (`attachmentUploads/{fileId}`). */
export interface AttachmentUploadDoc {
  target: AttachmentTarget;
  /** The assignment it is on, or whose work it is in; a handout's has `handoutId`. */
  courseworkId?: string;
  handoutId?: string;
  courseId: string;
  /** The student whose work it joins; null for a teacher's file. */
  studentUid: string | null;
  uploadedBy: string;
  name: string;
  contentType: AttachmentContentType;
  sizeBytes: number;
  storageKey: string;
  startedAt: number;
  /**
   * Started for an item not saved yet. A new assignment's or handout's form
   * reserves its id so files can be added while it is written (Faisal,
   * 2026-10-13); such a file is held rather than refused until it is saved there.
   */
  reserved: boolean;
  /** The file, confirmed and waiting for its item (`adoptHeldFiles`). */
  held: AttachmentFile | null;
}

const uploadRef = (fileId: string) => db().collection(COLLECTIONS.attachmentUploads).doc(fileId);
const cwRef = (id: string) => db().collection(COLLECTIONS.coursework).doc(id);
const itemRef = (item: Item) => db().collection(ITEM_KINDS[item.kind].collection).doc(item.id);
const subRef = (uid: string, cwId: string) => db().collection(COLLECTIONS.submissions).doc(submissionId(uid, cwId));
const draftRef = (uid: string, cwId: string) => db().collection(COLLECTIONS.drafts).doc(submissionId(uid, cwId));

function idOf(v: unknown, name: string): string {
  if (typeof v !== 'string' || !v || v.length > 200) throw new HttpsError('invalid-argument', `${name} is required.`);
  return v;
}

async function readCoursework(id: string): Promise<CourseworkDoc> {
  const snap = await cwRef(id).get();
  if (!snap.exists) throw new HttpsError('not-found', 'No such assignment.');
  return snap.data() as CourseworkDoc;
}

/**
 * A teacher's files leaving the item that holds them, in the transaction that
 * takes them off it. Each is named by a record the daily sweep clears, so
 * whatever happens next its bytes are never left with nothing naming them.
 * Call what this returns once the transaction is through: it deletes them now.
 *
 * The record names no item, so it counts against no item's ten, and nobody
 * uploaded it, so no late confirmation can put the file back.
 */
export function queuedDeletionRecord(courseId: string, f: Pick<AttachmentFile, 'name' | 'contentType' | 'sizeBytes' | 'storageKey'>): AttachmentUploadDoc {
  return {
    target: 'coursework',
    courseId,
    studentUid: null,
    uploadedBy: '',
    name: f.name,
    contentType: f.contentType,
    sizeBytes: f.sizeBytes,
    storageKey: f.storageKey,
    startedAt: 0,
    reserved: false,
    held: null,
  };
}

/** Delete bytes whose records are already gone; a failure is reported and left for the daily sweep. Returns how many were removed. */
export async function clearQueuedFiles(files: readonly Pick<AttachmentFile, 'id' | 'storageKey'>[]): Promise<number> {
  let cleared = 0;
  for (const f of files) {
    try {
      await deleteObject(f.storageKey);
      await uploadRef(f.id).delete();
      cleared += 1;
    } catch (e) {
      // The sweep's, then: the file has left its item either way.
      await reportError(e, { source: 'letGo' });
    }
  }
  return cleared;
}

export function letGo(tx: Transaction, courseId: string, files: readonly AttachmentFile[]): () => Promise<number> {
  for (const f of files) tx.set(uploadRef(f.id), queuedDeletionRecord(courseId, f));
  return () => clearQueuedFiles(files);
}

/** The item a request names: `handoutId` for a handout's file, `courseworkId` for any other. */
function itemOf(d: Record<string, unknown>): Item {
  return typeof d.handoutId === 'string'
    ? { kind: 'handout', id: idOf(d.handoutId, 'handoutId') }
    : { kind: 'coursework', id: idOf(d.courseworkId, 'courseworkId') };
}

/** Whether an upload was started for this item. */
const isFor = (up: AttachmentUploadDoc, item: Item) => up[ITEM_KINDS[item.kind].field] === item.id;

/** What an item's record takes with a change to its files: a posted assignment says it was edited. */
const touched = (item: Item, doc: ItemDoc, now: number) => ({
  updatedAt: now,
  ...(item.kind === 'coursework' && (doc as CourseworkDoc).status === 'posted' ? { editedAt: now } : {}),
});

/** A student's open work, which is the only work files can be added to. */
async function openWork(studentUid: string, cwId: string): Promise<SubmissionDoc> {
  const sub = (await subRef(studentUid, cwId).get()).data() as SubmissionDoc | undefined;
  if (!sub?.active) throw new HttpsError('permission-denied', 'That assignment is not yours.');
  const course = (await db().collection(COLLECTIONS.courses).doc(sub.courseId).get()).data() as CourseDoc;
  if (!canHandIn(workState(sub, todayInZone(INSTITUTE_TIMEZONE), course.effectiveActive))) {
    throw new HttpsError('failed-precondition', 'This work is not open for changes.');
  }
  return sub;
}

/** How many files the item, or the student's work on it, already has, counting those still on their way in. */
async function fileCount(item: Item, studentUid: string | null): Promise<number> {
  const holder = studentUid === null ? itemRef(item) : draftRef(studentUid, item.id);
  const stored = Object.keys(((await holder.get()).data() as Pick<ItemDoc, 'files'> | undefined)?.files ?? {}).length;
  const pending = await db()
    .collection(COLLECTIONS.attachmentUploads)
    .where(ITEM_KINDS[item.kind].field, '==', item.id)
    .where('studentUid', '==', studentUid)
    .get();
  return stored + pending.size;
}

// ----------------------------------------------------------------- start --

interface StartInput {
  target: AttachmentTarget;
  item: Item;
  /** The class, which only an item not saved yet needs to be told. */
  courseId: string | null;
  name: string;
  sizeBytes: number;
}

function validateStartAttachment(data: unknown): StartInput {
  const d = (data ?? {}) as Record<string, unknown>;
  const item = itemOf(d);
  if (d.target !== item.kind && !(d.target === 'work' && item.kind === 'coursework')) {
    throw new HttpsError('invalid-argument', 'target is the assignment, the handout or your work.');
  }
  const name = typeof d.name === 'string' ? d.name.trim().slice(0, MAX_NAME) : '';
  if (!name) throw new HttpsError('invalid-argument', 'A file name is required.');
  if (typeof d.sizeBytes !== 'number' || !Number.isInteger(d.sizeBytes) || d.sizeBytes < 0) {
    throw new HttpsError('invalid-argument', 'sizeBytes must be a whole number.');
  }
  const problem = attachmentProblem(name, d.sizeBytes);
  if (problem) throw new HttpsError('invalid-argument', problem);
  const courseId = d.courseId === undefined || d.courseId === null ? null : idOf(d.courseId, 'courseId');
  return { target: d.target as AttachmentTarget, item, courseId, name, sizeBytes: d.sizeBytes };
}

async function beginAttachment(
  input: StartInput,
  uploaderUid: string,
  studentUid: string | null,
  courseId: string,
  reserved: boolean,
) {
  if ((await fileCount(input.item, studentUid)) >= MAX_ATTACHMENTS) {
    throw new HttpsError('failed-precondition', `There can be ${MAX_ATTACHMENTS} files at most.`);
  }
  const fileId = db().collection(COLLECTIONS.attachmentUploads).doc().id;
  const contentType = attachmentContentType(input.name) as AttachmentContentType;
  const storageKey =
    studentUid === null
      ? ITEM_KINDS[input.item.kind].key(input.item.id, fileId)
      : workFileKey(studentUid, input.item.id, fileId);
  const doc: AttachmentUploadDoc = {
    target: input.target,
    [ITEM_KINDS[input.item.kind].field]: input.item.id,
    courseId,
    studentUid,
    uploadedBy: uploaderUid,
    name: input.name,
    contentType,
    sizeBytes: input.sizeBytes,
    storageKey,
    startedAt: Date.now(),
    reserved,
    held: null,
  };
  await uploadRef(fileId).set(doc);
  const put = await signPut(storageKey, contentType, UPLOAD_URL_TTL_MS);
  return { fileId, url: put.url, headers: put.headers, expiresAt: put.expiresAt };
}

/**
 * Not audited: nothing changes for anyone until the file is confirmed, and
 * a teacher's file is audited then.
 */
export const startAttachmentUpload = reportedCall(async (req) => {
  const input = validateStartAttachment(req.data);
  if (input.target !== 'work') {
    // An item not saved yet has no record to name its class, so its form
    // names it — and the caller must teach that class all the same.
    const snap = await itemRef(input.item).get();
    const courseId = snap.exists ? (snap.data() as ItemDoc).courseId : input.courseId;
    if (!courseId) throw new HttpsError('not-found', `No such ${ITEM_KINDS[input.item.kind].word}.`);
    const uid = await requireCourseScope(req, courseId);
    // Nothing is posted to an archived class, a file on an old handout included.
    if (input.item.kind === 'handout') await assertClassRuns(courseId);
    return beginAttachment(input, uid, null, courseId, !snap.exists);
  }
  const cw = await readCoursework(input.item.id);
  const uid = requireStudent(req);
  await openWork(uid, input.item.id);
  return beginAttachment(input, uid, uid, cw.courseId, false);
}, MEDIA_WRITE_SECRETS);

/**
 * Discard an upload that never became a file. A failed or abandoned upload
 * otherwise counts against the ten-file limit until the daily sweep; this
 * frees the place at once. Only the uploader may cancel it, and a confirmed
 * held file is refused because removing that is `removeAttachment`'s job.
 */
export const cancelAttachmentUpload = reportedCall(
  async (req) => {
    const uid = requireMember(req).uid;
    const fileId = idOf((req.data as { fileId?: unknown } | null)?.fileId, 'fileId');
    const taken = await db().runTransaction(async (tx) => {
      const ref = uploadRef(fileId);
      const up = (await tx.get(ref)).data() as AttachmentUploadDoc | undefined;
      if (!up) return null;
      // A queued deletion record has no uploader: cancelling it again is a
      // no-op, not someone else's file.
      if (up.uploadedBy === '') return null;
      if (up.uploadedBy !== uid) throw new HttpsError('permission-denied', 'That file is not yours to cancel.');
      if (up.held) return null;
      tx.set(ref, queuedDeletionRecord(up.courseId, up));
      return { storageKey: up.storageKey };
    });
    if (taken) {
      // Delete what arrived now, but leave the queued record for the sweep:
      // the signed PUT URL is good for half an hour, so a late PUT could
      // recreate the object after this returns.
      try {
        await deleteObject(taken.storageKey);
      } catch (e) {
        await reportError(e, { source: 'cancelAttachmentUpload' });
      }
    }
    return { cancelled: taken !== null };
  },
  MEDIA_WRITE_SECRETS,
);

// -------------------------------------------------------------- finalize --

const ZIP_FAMILY = ['zip', 'docx', 'xlsx', 'pptx'];
const OLE_FAMILY = ['cfb', 'doc', 'xls', 'ppt'];

/**
 * Whether the bytes are the kind of file the name says, and an audio file's
 * length. Office files are ZIP (or, for the old formats, OLE) containers, so
 * the container is what is checked; text has no signature, so text is any
 * file the detector recognises as nothing in particular.
 */
async function judgeAttachment(
  up: AttachmentUploadDoc,
  sizeBytes: number,
): Promise<{ ok: true; durationSec: number | null } | { ok: false; reason: string }> {
  const kind = attachmentKind(up.contentType);
  if (kind === 'audio') {
    let verdict;
    try {
      verdict = judgeProbe(await probeObject(up.storageKey, sizeBytes), 'audio');
    } catch (e) {
      if (!(e instanceof UnreadableMedia)) throw e;
      return { ok: false, reason: 'This file could not be read as audio.' };
    }
    if (!verdict.ok) {
      // The upload probe's wording names M4A and MP3; attachments take more.
      return { ok: false, reason: /picture/.test(verdict.reason) ? 'Video cannot be attached. Attach the audio alone.' : 'This audio could not be read. Save it as M4A or MP3 and attach that.' };
    }
    if (up.target !== 'work' && verdict.durationSec > MAX_TEACHER_AUDIO_SEC) {
      return {
        ok: false,
        reason: 'Audio you attach can be 15 minutes at most. Class recordings reach students through the register, never as attachments.',
      };
    }
    return { ok: true, durationSec: verdict.durationSec };
  }
  const detected = await fileTypeFromTokenizer(await objectTokenizer(up.storageKey, sizeBytes));
  const ext = up.name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? '';
  const fits =
    ext === 'txt'
      ? detected === undefined
      : ext === 'pdf'
        ? detected?.ext === 'pdf'
        : ['docx', 'xlsx', 'pptx'].includes(ext)
          ? ZIP_FAMILY.includes(detected?.ext ?? '')
          : ['doc', 'xls', 'ppt'].includes(ext)
            ? OLE_FAMILY.includes(detected?.ext ?? '')
            : detected?.mime === up.contentType;
  if (fits) return { ok: true, durationSec: null };
  if (detected?.mime.startsWith('video/')) return { ok: false, reason: 'Video cannot be attached.' };
  return { ok: false, reason: `This file is not the ${kind} its name says it is. Save it again and attach the new copy.` };
}

interface FinalizeInput {
  item: Item;
  fileId: string;
}

function validateFinalizeAttachment(data: unknown): FinalizeInput {
  const d = (data ?? {}) as Record<string, unknown>;
  return { item: itemOf(d), fileId: idOf(d.fileId, 'fileId') };
}

/** Throw a file away with the reason the person is told. */
async function discard(fileId: string, up: AttachmentUploadDoc, reason: string): Promise<never> {
  await deleteObject(up.storageKey);
  await uploadRef(fileId).delete();
  throw new HttpsError('failed-precondition', reason);
}

/**
 * Confirm a file arrived and put it where it belongs. The cap and the open
 * state are checked again here, in the transaction that adds the file: two
 * uploads started together must not both land as the eleventh.
 */
async function finalizeAttachmentRecord(input: FinalizeInput, callerUid: string) {
  const snap = await uploadRef(input.fileId).get();
  const up = snap.data() as AttachmentUploadDoc | undefined;
  if (!up || !isFor(up, input.item) || up.uploadedBy !== callerUid) {
    throw new HttpsError('failed-precondition', 'That file is not on its way in. Add it again.');
  }
  const object = await head(up.storageKey);
  if (!object) throw new HttpsError('failed-precondition', 'The file did not arrive. Add it again.');
  if (object.sizeBytes > MAX_ATTACHMENT_BYTES) return discard(input.fileId, up, 'Too large: a file can be 25 MB at most.');
  const verdict = await judgeAttachment(up, object.sizeBytes);
  if (!verdict.ok) return discard(input.fileId, up, verdict.reason);

  const file: AttachmentFile = {
    id: input.fileId,
    name: up.name,
    contentType: up.contentType,
    sizeBytes: object.sizeBytes,
    durationSec: verdict.durationSec,
    storageKey: up.storageKey,
    // Chosen-order, not arrival-order (AttachmentFile.addedAt).
    addedAt: up.startedAt,
  };
  try {
    await db().runTransaction(async (tx) => {
      // CONFIRMED ALREADY, by another call for the same file: sent twice. It is
      // where it belongs, and refusing it now (at the ten, say) deleted the
      // bytes the first call had just attached.
      const mine = (await tx.get(uploadRef(input.fileId))).data() as AttachmentUploadDoc | undefined;
      if (mine?.held) return;
      if (up.target !== 'work') {
        const doc = (await tx.get(itemRef(input.item))).data() as ItemDoc | undefined;
        if (own(doc?.files, input.fileId)) return;
        if (!mine || !isFor(mine, input.item) || mine.uploadedBy !== callerUid) {
          throw new HttpsError('failed-precondition', 'That file is not on its way in. Add it again.');
        }
        if (input.item.kind === 'handout') {
          const courseId = doc?.courseId ?? up.courseId;
          const course = (await tx.get(db().collection(COLLECTIONS.courses).doc(courseId))).data() as CourseDoc | undefined;
          if (!course?.effectiveActive) throw new HttpsError('failed-precondition', 'This course is archived.');
        }
        if (!doc && up.reserved) {
          // HELD for the item its form will save at this id, counted against
          // the ten with the others held for it.
          const held = (
            await tx.get(db().collection(COLLECTIONS.attachmentUploads).where(ITEM_KINDS[input.item.kind].field, '==', input.item.id))
          )
            .docs.filter((d) => (d.data() as AttachmentUploadDoc).held).length;
          if (held >= MAX_ATTACHMENTS) {
            throw new HttpsError('failed-precondition', `There can be ${MAX_ATTACHMENTS} files at most.`);
          }
          tx.update(uploadRef(input.fileId), { held: file });
          return;
        }
        if (!doc) throw new HttpsError('not-found', `That ${ITEM_KINDS[input.item.kind].word} was deleted.`);
        if (Object.keys(doc.files).length >= MAX_ATTACHMENTS) {
          throw new HttpsError('failed-precondition', `There can be ${MAX_ATTACHMENTS} files at most.`);
        }
        tx.update(itemRef(input.item), { [`files.${input.fileId}`]: file, ...touched(input.item, doc, Date.now()) });
      } else {
        const uid = up.studentUid as string;
        const cwId = input.item.id;
        const draft = (await tx.get(draftRef(uid, cwId))).data() as DraftDoc | undefined;
        if (own(draft?.files, input.fileId)) return;
        const sub = (await tx.get(subRef(uid, cwId))).data() as SubmissionDoc | undefined;
        if (own(sub?.files, input.fileId) || sub?.attempts.some((a) => own(a.files, input.fileId))) return;
        if (!mine || !isFor(mine, input.item) || mine.uploadedBy !== callerUid) {
          throw new HttpsError('failed-precondition', 'That file is not on its way in. Add it again.');
        }
        if (sub?.state !== 'open' || !sub.active) throw new HttpsError('failed-precondition', 'This work is not open for changes.');
        if (Object.keys(draft?.files ?? {}).length >= MAX_ATTACHMENTS) {
          throw new HttpsError('failed-precondition', `There can be ${MAX_ATTACHMENTS} files at most.`);
        }
        if (draft) {
          tx.update(draftRef(uid, cwId), { [`files.${input.fileId}`]: file, updatedAt: Date.now() });
        } else {
          const fresh: DraftDoc = {
            studentUid: uid,
            courseworkId: cwId,
            courseId: up.courseId,
            note: '',
            files: { [input.fileId]: file },
            updatedAt: Date.now(),
          };
          tx.set(draftRef(uid, cwId), fresh);
        }
      }
      tx.delete(uploadRef(input.fileId));
    });
  } catch (e) {
    /*
     * A TRANSACTION THAT COMMITTED CAN STILL REJECT: the answer was lost on
     * the way back, so the file is already in place. Deleting its bytes here
     * then removed a file the item or the student's work now names. Look
     * first; only a file that is nowhere is refused and cleaned up.
     */
    let settled: 'in-place' | { id: string; storageKey: string } | null;
    try {
      settled = await settleFailedFinalize(input, up, callerUid);
    } catch {
      // No safe answer about whether it landed: leave the upload and its bytes
      // for the retry or the sweep rather than risk deleting a live file.
      throw e;
    }
    if (settled === 'in-place') return { file, target: up.target };
    if (settled) await clearQueuedFiles([settled]);
    throw e;
  }
  return { file, target: up.target };
}

/**
 * After a finalize error, settle in a transaction whether the file landed or
 * its upload may be discarded. A plain check-then-delete let a concurrent
 * confirmation attach the file after the check, and the delete then removed
 * bytes the item now named. Returns `in-place` when the destination or a held
 * record names this file, `null` when the upload record is gone or belongs to
 * someone else, or the queued deletion record to clear immediately.
 */
async function settleFailedFinalize(
  input: FinalizeInput,
  up: AttachmentUploadDoc,
  callerUid: string,
): Promise<'in-place' | { id: string; storageKey: string } | null> {
  return db().runTransaction(async (tx) => {
    const upload = (await tx.get(uploadRef(input.fileId))).data() as AttachmentUploadDoc | undefined;
    let referenced = upload?.held?.storageKey === up.storageKey;
    if (!referenced && up.target !== 'work') {
      const doc = (await tx.get(itemRef(input.item))).data() as ItemDoc | undefined;
      referenced = own(doc?.files, input.fileId)?.storageKey === up.storageKey;
    } else if (!referenced) {
      const uid = up.studentUid as string;
      const draft = (await tx.get(draftRef(uid, input.item.id))).data() as DraftDoc | undefined;
      referenced = own(draft?.files, input.fileId)?.storageKey === up.storageKey;
      if (!referenced) {
        const sub = (await tx.get(subRef(uid, input.item.id))).data() as SubmissionDoc | undefined;
        referenced = [sub?.files, ...(sub?.attempts ?? []).map((a) => a.files)].some(
          (files) => own(files, input.fileId)?.storageKey === up.storageKey,
        );
      }
    }
    if (referenced) return 'in-place' as const;
    if (!upload || !isFor(upload, input.item) || upload.uploadedBy !== callerUid || upload.storageKey !== up.storageKey) {
      return null;
    }
    tx.set(uploadRef(input.fileId), queuedDeletionRecord(up.courseId, up));
    return { id: input.fileId, storageKey: up.storageKey };
  });
}

/** A teacher's file is in the audit history; a student's work is not. */
export const finalizeAttachment = auditedCall(
  'finalizeAttachment',
  async (req, audit) => {
    const input = validateFinalizeAttachment(req.data);
    const { courseId, saved } = await courseOfAttachment(input.item, input.fileId);
    const uid = isStudentCaller(req)
      ? requireStudent(req)
      : await requireCourseScope(req, courseId);
    const res = await finalizeAttachmentRecord(input, uid);
    audit.courseId = courseId;
    audit.targets = aboutItem(input.item, courseId, saved);
    audit.noop = res.target === 'work';
    audit.detail = { file: res.file.name };
    return { file: res.file };
  },
  MEDIA_WRITE_SECRETS,
);

/** The class a file is for: its item's, or — for one not saved yet — the class its upload was started for. */
async function courseOfAttachment(item: Item, fileId: string): Promise<{ courseId: string; saved: boolean }> {
  const snap = await itemRef(item).get();
  if (snap.exists) return { courseId: (snap.data() as ItemDoc).courseId, saved: true };
  const up = (await uploadRef(fileId).get()).data() as AttachmentUploadDoc | undefined;
  if (!up?.reserved || !isFor(up, item)) throw new HttpsError('not-found', `No such ${ITEM_KINDS[item.kind].word}.`);
  return { courseId: up.courseId, saved: false };
}

/**
 * What a change to a file was about. A form's file can be added before the
 * item is SAVED, and an entry naming an item that does not exist yet would
 * read, for good, as one "no longer in the app": until then it is the class's.
 */
function aboutItem(item: Item, courseId: string, saved: boolean): Record<string, string> {
  return saved ? { [ITEM_KINDS[item.kind].field]: item.id } : { courseId };
}

/** A file held for an item not saved yet, for a teacher of its class. */
async function heldFile(req: CallableRequest, item: Item, fileId: string): Promise<AttachmentUploadDoc & { held: AttachmentFile }> {
  const up = (await uploadRef(fileId).get()).data() as AttachmentUploadDoc | undefined;
  if (isStudentCaller(req) || !up?.held || !isFor(up, item)) {
    throw new HttpsError('not-found', 'That file is not available.');
  }
  await requireCourseScope(req, up.courseId);
  return up as AttachmentUploadDoc & { held: AttachmentFile };
}

function isStudentCaller(req: CallableRequest): boolean {
  return (req.auth?.token as TokenClaims | undefined)?.role === 'student';
}

// ---------------------------------------------------------------- remove --

/**
 * Take a file off. A teacher's from the assignment or the handout, at any
 * time — but not the last file of a handout with no text, which would leave
 * students an empty page. `held: true` is a form giving back what it never
 * saved: an item that turns out to be saved, by a save whose answer was lost,
 * keeps its files. A student's
 * only from their draft — work handed in is the teacher's to see, and comes
 * back to the draft only by taking it back.
 */
export const removeAttachment = auditedCall(
  'removeAttachment',
  async (req, audit) => {
    const d = (req.data ?? {}) as Record<string, unknown>;
    const item = itemOf(d);
    const cwId = item.id;
    const fileId = idOf(d.fileId, 'fileId');
    const snap = await itemRef(item).get();
    if (!snap.exists) {
      /*
       * Held for an item not saved yet: it goes, bytes and all — in a
       * transaction with the item absent and the record still held. A plain
       * read followed by a delete let the form's save adopt the file in
       * between, leaving the saved item pointing at bytes this then removed.
       * The queued record makes a store failure the sweep's to finish.
       */
      const checked = await heldFile(req, item, fileId);
      audit.courseId = checked.courseId;
      audit.targets = aboutItem(item, checked.courseId, false);
      const taken = await db().runTransaction(async (tx) => {
        const [itemSnap, upSnap] = await tx.getAll(itemRef(item), uploadRef(fileId));
        if (itemSnap.exists) {
          throw new HttpsError('failed-precondition', `That ${ITEM_KINDS[item.kind].word} is saved, with its files.`);
        }
        const up = upSnap.data() as AttachmentUploadDoc | undefined;
        if (isStudentCaller(req) || !up?.held || !isFor(up, item)) {
          throw new HttpsError('not-found', 'That file is not available.');
        }
        return { file: up.held, clear: letGo(tx, up.courseId, [up.held]) };
      });
      await taken.clear();
      audit.detail = { file: taken.file.name };
      return { removed: fileId };
    }
    if (d.held === true) throw new HttpsError('failed-precondition', `That ${ITEM_KINDS[item.kind].word} is saved, with its files.`);
    const doc = snap.data() as ItemDoc;
    audit.courseId = doc.courseId;
    audit.targets = aboutItem(item, doc.courseId, true);
    if (isStudentCaller(req) && item.kind === 'coursework') {
      const uid = requireStudent(req);
      // TAKEN OFF THE DRAFT IN THE TRANSACTION THAT CHECKS IT IS STILL OPEN:
      // a hand-in commits or it does not, so the file is either handed in
      // (and this refuses) or still in the draft (and only then are its bytes
      // queued to go). Deleting the bytes after a plain read could remove a
      // file a concurrent hand-in had just copied into the submission.
      const taken = await db().runTransaction(async (tx) => {
        const sub = (await tx.get(subRef(uid, cwId))).data() as SubmissionDoc | undefined;
        if (!sub?.active) throw new HttpsError('permission-denied', 'That assignment is not yours.');
        const course = (await tx.get(db().collection(COLLECTIONS.courses).doc(sub.courseId))).data() as CourseDoc | undefined;
        if (!canHandIn(workState(sub, todayInZone(INSTITUTE_TIMEZONE), course?.effectiveActive ?? false))) {
          throw new HttpsError('failed-precondition', 'This work is not open for changes.');
        }
        const draft = (await tx.get(draftRef(uid, cwId))).data() as DraftDoc | undefined;
        const file = own(draft?.files, fileId);
        if (!draft || !file) throw new HttpsError('not-found', 'No such file on your work.');
        tx.update(draftRef(uid, cwId), { [`files.${fileId}`]: FieldValue.delete(), updatedAt: Date.now() });
        return { clear: letGo(tx, draft.courseId, [file]) };
      });
      await taken.clear();
      audit.noop = true;
    } else {
      await requireCourseScope(req, doc.courseId);
      // What the item holds is read in the transaction that changes it: two
      // files taken off together each saw the other still there, and a handout
      // was left with nothing.
      const taken = await db().runTransaction(async (tx) => {
        const now = (await tx.get(itemRef(item))).data() as ItemDoc | undefined;
        const file = own(now?.files, fileId);
        if (!now || !file) throw new HttpsError('not-found', `No such file on the ${ITEM_KINDS[item.kind].word}.`);
        if (item.kind === 'handout') {
          const course = (await tx.get(db().collection(COLLECTIONS.courses).doc(now.courseId))).data() as CourseDoc | undefined;
          if (!course?.effectiveActive) throw new HttpsError('failed-precondition', 'This course is archived.');
        }
        if (item.kind === 'handout' && !(now as HandoutDoc).body && Object.keys(now.files).length === 1) {
          throw new HttpsError('failed-precondition', 'This is all the handout has. Add text or another file first, or delete the handout.');
        }
        tx.update(itemRef(item), { [`files.${fileId}`]: FieldValue.delete(), ...touched(item, now, Date.now()) });
        return { file, clear: letGo(tx, now.courseId, [file]) };
      });
      await taken.clear();
      audit.detail = { file: taken.file.name };
    }
    return { removed: fileId };
  },
  MEDIA_WRITE_SECRETS,
);

// ------------------------------------------------------------------ read --

/** A student's file, wherever it is kept: the work handed in, an earlier attempt, or (for them alone) the draft. */
function findWorkFile(sub: SubmissionDoc | undefined, draft: DraftDoc | undefined, fileId: string): AttachmentFile | undefined {
  const maps: AttachmentMap[] = [sub?.files ?? {}, ...(sub?.attempts ?? []).map((a) => a.files), draft?.files ?? {}];
  return maps.map((m) => own(m, fileId)).find(Boolean);
}

/**
 * A link that opens one file for an hour, for someone allowed to see it: a
 * teacher's file for the class's teachers and the students it was given to;
 * a student's file for that student and the class's teachers — but a draft
 * for the student alone, since nobody sees work before it is handed in. A
 * handout's file opens for its class's students while the class runs.
 */
export const getAttachmentUrl = reportedCall(async (req) => {
  const d = (req.data ?? {}) as Record<string, unknown>;
  const item = itemOf(d);
  const cwId = item.id;
  const fileId = idOf(d.fileId, 'fileId');
  const studentUid = d.studentUid === undefined || d.studentUid === null ? null : idOf(d.studentUid, 'studentUid');
  const snap = await itemRef(item).get();
  if (!snap.exists && studentUid === null) {
    // Held for an item not saved yet, which its teacher can open to check.
    const up = await heldFile(req, item, fileId);
    const link = await signGet(up.held.storageKey, READ_URL_TTL_MS, up.held.name);
    return { url: link.url, expiresAt: link.expiresAt, name: up.held.name, contentType: up.held.contentType };
  }
  let file: AttachmentFile | undefined;
  if (item.kind === 'handout') {
    const handout = snap.data() as HandoutDoc | undefined;
    if (!handout) throw new HttpsError('not-found', 'No such handout.');
    if (isStudentCaller(req)) await assertReadsHandouts(requireStudent(req), handout.courseId);
    else await requireCourseScope(req, handout.courseId);
    file = own(handout.files, fileId);
    return linkTo(file);
  }
  const cw = await readCoursework(cwId);
  if (isStudentCaller(req)) {
    const uid = requireStudent(req);
    const sub = (await subRef(uid, cwId).get()).data() as SubmissionDoc | undefined;
    if (!sub?.active || cw.status !== 'posted') throw new HttpsError('permission-denied', 'That assignment is not yours.');
    if (studentUid === null) file = own(cw.files, fileId);
    else if (studentUid === uid) file = findWorkFile(sub, (await draftRef(uid, cwId).get()).data() as DraftDoc | undefined, fileId);
    else throw new HttpsError('permission-denied', 'That is not your work.');
  } else {
    await requireCourseScope(req, cw.courseId);
    if (studentUid === null) file = own(cw.files, fileId);
    else file = findWorkFile((await subRef(studentUid, cwId).get()).data() as SubmissionDoc | undefined, undefined, fileId);
  }
  return linkTo(file);
}, MEDIA_READ_SECRETS);

async function linkTo(file: AttachmentFile | undefined) {
  if (!file) throw new HttpsError('not-found', 'That file is not available.');
  const link = await signGet(file.storageKey, READ_URL_TTL_MS, file.name);
  return { url: link.url, expiresAt: link.expiresAt, name: file.name, contentType: file.contentType };
}

/** A student reads a class's handouts while they are in it and it runs: the rule `firestore.rules` holds their text to. */
async function assertReadsHandouts(uid: string, courseId: string): Promise<void> {
  const enrolment = await db().collection(COLLECTIONS.enrollments).doc(enrollmentId(uid, courseId)).get();
  if ((enrolment.data() as EnrollmentDoc | undefined)?.active !== true) throw new HttpsError('permission-denied', 'You are not in that class.');
  await assertClassRuns(courseId);
}

async function assertClassRuns(courseId: string): Promise<void> {
  const course = (await db().collection(COLLECTIONS.courses).doc(courseId).get()).data() as CourseDoc | undefined;
  if (!course?.effectiveActive) throw new HttpsError('failed-precondition', 'This course is archived.');
}

// ----------------------------------------------------- an item being saved --

/** The id a new item's form reserved, and the files the form shows as held under it. */
export interface ReservedForm {
  id: string;
  held: string[];
}

/** Firestore's own ids, which a form's reserved id and its files' ids both are. */
const AUTO_ID = /^[A-Za-z0-9]{20}$/;

/** A new item's form: the id it reserved, and the files it holds. */
export function reservedFormOf(d: Record<string, unknown>): ReservedForm | undefined {
  if (d.id === undefined && d.held === undefined) return undefined;
  if (typeof d.id !== 'string' || !AUTO_ID.test(d.id)) throw new HttpsError('invalid-argument', 'id is not one a form can reserve.');
  if (
    !Array.isArray(d.held) ||
    d.held.length > MAX_ATTACHMENTS ||
    !d.held.every((f): f is string => typeof f === 'string' && AUTO_ID.test(f))
  ) {
    throw new HttpsError('invalid-argument', `held must list at most ${MAX_ATTACHMENTS} file ids.`);
  }
  return { id: d.id, held: [...new Set(d.held)] };
}

/**
 * Whether an item already at the id a form reserved is that form's own save,
 * whose answer was lost, being sent again: the same person's, and the form
 * shows every file it has. Such a save is finished, not refused, or the form
 * could be neither saved nor left.
 */
export function isSameForm(
  item: Pick<HandoutDoc | CourseworkDoc, 'createdBy' | 'files' | 'courseId'>,
  form: ReservedForm | undefined,
  callerUid: string,
  courseId: string,
): boolean {
  return item.createdBy === callerUid && item.courseId === courseId && !!form && Object.keys(item.files).every((id) => form.held.includes(id));
}

/**
 * The files a new item's form showed, to join it in the transaction that
 * saves it: only the caller's own, held for this item and this class. A read,
 * so it comes before the transaction's writes; `taken` is one of those.
 */
export async function adoptHeldFiles(
  tx: Transaction,
  item: Item,
  form: ReservedForm | undefined,
  callerUid: string,
  courseId: string,
): Promise<{ files: AttachmentMap; taken: (tx: Transaction) => void }> {
  const listed = form?.held.length ? await tx.getAll(...form.held.map(uploadRef)) : [];
  const held = listed.filter((d) => {
    const up = d.data() as AttachmentUploadDoc | undefined;
    return !!up?.held && isFor(up, item) && up.uploadedBy === callerUid && up.courseId === courseId && up.studentUid === null;
  });
  return {
    files: Object.fromEntries(held.map((d) => [d.id, (d.data() as AttachmentUploadDoc).held as AttachmentFile])),
    taken: (t) => held.forEach((d) => t.delete(d.ref)),
  };
}

// ----------------------------------------------------------------- sweep --

/**
 * Clear attachments started more than a day ago and never confirmed. A file
 * HELD for an assignment or handout not saved yet waits thirty days instead, because its
 * form may still be open — a teacher writing over a weekend loses nothing —
 * and goes on the day's clock once it is saved without it.
 */
export async function sweepAttachmentUploads(now: number): Promise<number> {
  const stale = await db()
    .collection(COLLECTIONS.attachmentUploads)
    .where('startedAt', '<', now - ABANDONED_AFTER_MS)
    .get();
  let cleared = 0;
  for (const doc of stale.docs) {
    /*
     * SETTLE EACH STALE RECORD IN A TRANSACTION BEFORE ITS BYTES GO. Deleting
     * the object from a plain read let a form save adopt a held file — or a
     * confirmation finish an upload — between the read and the delete, leaving
     * the saved item naming bytes this had just removed. Replacing the record
     * with a queued deletion also keeps a failed store delete for the next
     * sweep, instead of losing the only thing naming the object.
     */
    const queued = await db().runTransaction(async (tx) => {
      const snap = await tx.get(doc.ref);
      const up = snap.data() as AttachmentUploadDoc | undefined;
      if (!up) return null;
      if (up.held && up.startedAt >= now - HELD_FOR_MS) {
        const itemSnap = await tx.get(itemRef(itemOf({ ...up })));
        if (!itemSnap.exists) return null;
      }
      tx.set(doc.ref, queuedDeletionRecord(up.courseId, up));
      return { id: doc.id, storageKey: up.storageKey };
    });
    if (!queued) continue;
    cleared += await clearQueuedFiles([queued]);
  }
  return cleared;
}
