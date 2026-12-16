import { describe, it, beforeAll, beforeEach, expect, vi } from 'vitest';
import { initializeApp, getApps } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import type { CallableRequest } from 'firebase-functions/v2/https';
import {
  COLLECTIONS,
  EMULATOR_PROJECT_ID,
  INSTITUTE_TIMEZONE,
  type HandoutDoc,
  addDays,
  submissionId,
  todayInZone,
  type AttachmentFile,
  type DraftDoc,
} from '@sabeel/shared';
import { deleteObject } from '../../src/mediaStore';
import { createCohortRecord } from '../../src/cohorts';
import { createCourseRecord } from '../../src/courses';
import { createEnrollmentRecord } from '../../src/enrollments';
import { createCourseworkRecord, deleteCourseworkRecord, handInWork, postCourseworkRecord, saveGradeRecord } from '../../src/coursework';
import { removeAttachment, sweepAttachmentUploads } from '../../src/attachments';
import { deleteHandout } from '../../src/handouts';
import { applyDeleteRecording } from '../../src/recordings';
import { idTokenFor } from './emulatorToken';

/*
 * WHEN THE MEDIA STORE REFUSES. A logical delete removes the records and
 * queues every file for the daily sweep in the same Firestore transaction, then
 * deletes the bytes now where it can. A store failure part-way leaves the
 * records consistently gone and the remaining bytes named for the sweep — never
 * an assignment kept around pointing at files that are already missing.
 */
vi.mock('../../src/mediaStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/mediaStore')>();
  return { ...actual, deleteObject: vi.fn(actual.deleteObject) };
});
const storeRefuses = () => vi.mocked(deleteObject).mockRejectedValue(new Error('R2: 503 Service Unavailable'));

beforeAll(() => {
  if (getApps().length === 0) initializeApp({ projectId: EMULATOR_PROJECT_ID });
});

const db = () => getFirestore();
const TEACHER = 'teacher-sf';
const AMINAH = 'stu-sf-aminah';
const today = todayInZone(INSTITUTE_TIMEZONE);
let courseId = '';
let cwId = '';

/** A file as the assignment lists it; the store is refused, so its bytes need not exist. */
const sheet = (id: string): AttachmentFile => ({
  id,
  name: 'Sheet.pdf',
  contentType: 'application/pdf',
  sizeBytes: 100,
  durationSec: null,
  storageKey: `coursework/${id}/Sheet.pdf`,
  addedAt: 1,
});

beforeEach(async () => {
  vi.mocked(deleteObject).mockReset();
  for (const c of [
    COLLECTIONS.courses,
    COLLECTIONS.coursework,
    COLLECTIONS.submissions,
    COLLECTIONS.drafts,
    COLLECTIONS.grades,
    COLLECTIONS.submissionEvents,
    COLLECTIONS.attachmentUploads,
    COLLECTIONS.recordings,
  ]) {
    const snap = await db().collection(c).get();
    await Promise.all(snap.docs.map((d) => d.ref.delete()));
  }
  const { id: cohortId } = await createCohortRecord(TEACHER, 'Autumn');
  ({ id: courseId } = await createCourseRecord(TEACHER, { cohortId, name: 'Hikam' }));
  await db().collection(COLLECTIONS.courses).doc(courseId).update({ managerUids: [TEACHER] });
  await db().collection(COLLECTIONS.students).doc(AMINAH).set({ displayName: 'Aminah', email: 'a@example.com', status: 'active' });
  await createEnrollmentRecord(TEACHER, { studentUid: AMINAH, courseId });
  ({ id: cwId } = await createCourseworkRecord(TEACHER, courseId, {
    title: 'Reflection',
    instructions: '',
    dueDate: addDays(today, 7),
    lateUntil: null,
    grading: { kind: 'points', outOf: 10 },
  }));
  await db().collection(COLLECTIONS.coursework).doc(cwId).update({ [`files.f1`]: sheet('f1') });
  await postCourseworkRecord(TEACHER, cwId);
  const draft: DraftDoc = { studentUid: AMINAH, courseworkId: cwId, courseId, note: 'Mine', files: {}, updatedAt: 1 };
  await db().collection(COLLECTIONS.drafts).doc(submissionId(AMINAH, cwId)).set(draft);
  await handInWork(AMINAH, cwId);
  await saveGradeRecord(TEACHER, { courseworkId: cwId, studentUid: AMINAH, grade: { points: 8 }, feedback: '' });
});

const as = async (uid: string, data: unknown) =>
  ({ auth: { uid, token: { role: 'manager', status: 'active' }, rawToken: await idTokenFor(uid) }, data }) as unknown as CallableRequest;

describe('a delete the media store refuses', () => {
  it('an assignment: the records go and the refused bytes are swept', async () => {
    storeRefuses();
    await deleteCourseworkRecord(cwId, true);
    expect((await db().collection(COLLECTIONS.coursework).doc(cwId).get()).exists).toBe(false);
    expect((await db().collection(COLLECTIONS.submissions).doc(submissionId(AMINAH, cwId)).get()).exists).toBe(false);
    expect((await db().collection(COLLECTIONS.grades).doc(submissionId(AMINAH, cwId)).get()).exists).toBe(false);
    expect((await db().collection(COLLECTIONS.submissionEvents).where('courseworkId', '==', cwId).get()).size).toBe(0);
    // The file's bytes are named by a cleanup record for the sweep, not lost.
    expect((await db().collection(COLLECTIONS.attachmentUploads).doc('f1').get()).exists).toBe(true);
    vi.mocked(deleteObject).mockReset();
    vi.mocked(deleteObject).mockResolvedValue(undefined);
    await sweepAttachmentUploads(Date.now());
    expect(vi.mocked(deleteObject)).toHaveBeenCalledWith(sheet('f1').storageKey);
    expect((await db().collection(COLLECTIONS.attachmentUploads).doc('f1').get()).exists).toBe(false);
  });

  it('an assignment with two files: one store refusal still deletes it, and the sweep clears the other', async () => {
    await db().collection(COLLECTIONS.coursework).doc(cwId).update({ 'files.f2': sheet('f2') });
    let calls = 0;
    vi.mocked(deleteObject).mockImplementation(async () => {
      calls += 1;
      if (calls === 2) throw new Error('R2: 503 Service Unavailable');
    });
    await deleteCourseworkRecord(cwId, true);
    expect((await db().collection(COLLECTIONS.coursework).doc(cwId).get()).exists).toBe(false);
    expect((await db().collection(COLLECTIONS.submissions).doc(submissionId(AMINAH, cwId)).get()).exists).toBe(false);
    expect(calls).toBe(2);
    expect((await db().collection(COLLECTIONS.attachmentUploads).doc('f2').get()).exists).toBe(true);
    vi.mocked(deleteObject).mockReset();
    vi.mocked(deleteObject).mockResolvedValue(undefined);
    await sweepAttachmentUploads(Date.now());
    expect(vi.mocked(deleteObject)).toHaveBeenCalledWith(sheet('f2').storageKey);
    expect((await db().collection(COLLECTIONS.attachmentUploads).doc('f2').get()).exists).toBe(false);
  });

  it('a recording: one of two files refused still deletes it, and the sweep clears the other', async () => {
    const item = (id: string) => ({
      id,
      part: 1,
      version: 'audio' as const,
      kind: 'audio' as const,
      label: null,
      status: 'ready' as const,
      failReason: null,
      hidden: false,
      storageKey: `media/rec-sf/${id}`,
      contentType: 'audio/mp4',
      sizeBytes: 10,
      durationSec: 1,
      width: null,
      height: null,
      source: 'manual' as const,
      zoom: null,
      addedAt: 1,
      addedBy: TEACHER,
    });
    await db().collection(COLLECTIONS.recordings).doc('rec-sf').set({
      sessionId: 'session-sf',
      courseId,
      status: 'draft',
      media: { m1: item('m1'), m2: item('m2') },
    });
    let calls = 0;
    vi.mocked(deleteObject).mockImplementation(async () => {
      calls += 1;
      if (calls === 2) throw new Error('R2: 503 Service Unavailable');
    });
    await applyDeleteRecording('rec-sf');
    expect((await db().collection(COLLECTIONS.recordings).doc('rec-sf').get()).exists).toBe(false);
    expect((await db().collection(COLLECTIONS.attachmentUploads).doc('m2').get()).exists).toBe(true);
    vi.mocked(deleteObject).mockReset();
    vi.mocked(deleteObject).mockResolvedValue(undefined);
    await sweepAttachmentUploads(Date.now());
    expect(vi.mocked(deleteObject)).toHaveBeenCalledWith('media/rec-sf/m2');
    expect((await db().collection(COLLECTIONS.attachmentUploads).doc('m2').get()).exists).toBe(false);
  });

  it('a recording: media that arrives before the delete transaction is queued too', async () => {
    const item = (id: string) => ({
      id,
      part: 1,
      version: 'audio' as const,
      kind: 'audio' as const,
      label: null,
      status: 'ready' as const,
      failReason: null,
      hidden: false,
      storageKey: `media/rec-sf/${id}`,
      contentType: 'audio/mp4',
      sizeBytes: 10,
      durationSec: 1,
      width: null,
      height: null,
      source: 'manual' as const,
      zoom: null,
      addedAt: 1,
      addedBy: TEACHER,
    });
    const ref = db().collection(COLLECTIONS.recordings).doc('rec-sf');
    await ref.set({ sessionId: 'session-sf', courseId, status: 'draft', media: { m1: item('m1') } });
    const fdb = getFirestore();
    const original = fdb.runTransaction.bind(fdb);
    const spy = vi.spyOn(fdb, 'runTransaction').mockImplementation(async (fn, opts) => {
      if ((await ref.get()).exists) await ref.update({ 'media.m2': item('m2') });
      return original(fn, opts);
    });
    try {
      await applyDeleteRecording('rec-sf');
    } finally {
      spy.mockRestore();
    }
    expect((await ref.get()).exists).toBe(false);
    expect(vi.mocked(deleteObject)).toHaveBeenCalledWith('media/rec-sf/m2');
  });

  it('a teacher’s file: it is off the assignment, and the sweep clears its bytes', async () => {
    storeRefuses();
    await removeAttachment.run(await as(TEACHER, { courseworkId: cwId, fileId: 'f1' }));
    expect((await db().collection(COLLECTIONS.coursework).doc(cwId).get()).data()?.files).toEqual({});
    vi.mocked(deleteObject).mockReset();
    vi.mocked(deleteObject).mockResolvedValue(undefined);
    await sweepAttachmentUploads(Date.now());
    expect(vi.mocked(deleteObject)).toHaveBeenCalledWith(sheet('f1').storageKey);
    expect((await db().collection(COLLECTIONS.attachmentUploads).doc('f1').get()).exists).toBe(false);
  });
});

/*
 * A COLLEAGUE'S FILE CONFIRMED WHILE THE DELETE IS UNDER WAY, before the
 * transaction that removes the item: the transaction reads the files as they
 * stand then and queues any that appeared since the first read.
 */
describe('a file that lands on something being deleted', () => {
  const late = sheet('late1');
  /** Deleted, or named by a record the sweep deletes it by. */
  const accountedFor = async () =>
    vi.mocked(deleteObject).mock.calls.some(([key]) => key === late.storageKey) ||
    (await db().collection(COLLECTIONS.attachmentUploads).where('storageKey', '==', late.storageKey).get()).size > 0;

  it('an assignment leaves no file behind with nothing naming it', async () => {
    const ref = db().collection(COLLECTIONS.coursework).doc(cwId);
    const fdb = getFirestore();
    const original = fdb.runTransaction.bind(fdb);
    const spy = vi.spyOn(fdb, 'runTransaction').mockImplementation(async (fn, opts) => {
      if ((await ref.get()).exists) await ref.update({ 'files.late1': late });
      return original(fn, opts);
    });
    try {
      await deleteCourseworkRecord(cwId, true);
    } finally {
      spy.mockRestore();
    }
    expect((await ref.get()).exists).toBe(false);
    expect(await accountedFor()).toBe(true);
  });

  it('a handout neither: it is gone before its bytes are, so nothing can land on it', async () => {
    const ref = db().collection(COLLECTIONS.handouts).doc('storehandout00000001');
    const doc: HandoutDoc = { courseId, cohortId: 'c', title: 'Week 1', body: '', files: { h1: sheet('h1') }, createdAt: 1, createdBy: TEACHER, updatedAt: 1 };
    await ref.set(doc);
    let landed = false;
    vi.mocked(deleteObject).mockImplementation(async () => {
      landed ||= (await ref.get()).exists;
    });
    await deleteHandout.run(await as(TEACHER, { handoutId: ref.id }));
    expect((await ref.get()).exists).toBe(false);
    expect(landed).toBe(false);
  });
});
