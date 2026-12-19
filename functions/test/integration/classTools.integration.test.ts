import { describe, it, beforeAll, beforeEach, expect, vi } from 'vitest';
import { initializeApp, getApps } from 'firebase-admin/app';
import { getAuth, type CreateRequest } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import type { CallableRequest } from 'firebase-functions/v2/https';
import {
  COLLECTIONS,
  EMULATOR_PROJECT_ID,
  attendanceRecordId,
  describeAuditEntry,
  enrollmentId,
  submissionId,
  type AuditEntryDoc,
  type CourseDoc,
  type HandoutDoc,
  type ImportAccount,
  type SessionDoc,
  type StudentDoc,
} from '@sabeel/shared';
import { createCohortRecord } from '../../src/cohorts';
import { applyCourseUpdate, createCourseRecord, deleteCourse, editCourse } from '../../src/courses';
import { createCoursework, createCourseworkRecord, deleteCourseworkRecord, postCourseworkRecord } from '../../src/coursework';
import { applyEnrollmentActive, createEnrollmentRecord } from '../../src/enrollments';
import { noteFirstSignIn, recordFirstSignIn } from '../../src/firstSignIn';
import { createHandout, deleteHandout, updateHandout } from '../../src/handouts';
import { finalizeAttachment, getAttachmentUrl, removeAttachment, startAttachmentUpload } from '../../src/attachments';
import { clearAttendance, createSessionRecord, deleteSession, submitAttendance } from '../../src/sessions';
import { checkStudentImport, importStudents } from '../../src/studentImport';
import { createStudent, createStudentAccount } from '../../src/students';
import { sweepCleanupTasks } from '../../src/recordings';
import { PDF } from '../mediaSamples';
import { idTokenFor } from './emulatorToken';
import { objectExists } from './mediaObjects';

/**
 * Running a class (its name and join link, its handouts, taking a register
 * back, deleting what is empty) and the people in it (an import, the classes
 * on their record, their first sign-in), each driven through the real
 * callable and read back where the person it was promised to would see it.
 */
beforeAll(() => {
  if (getApps().length === 0) initializeApp({ projectId: EMULATOR_PROJECT_ID });
});

const db = () => getFirestore();
const ADMIN = 'tools-admin';
const TEACHER = 'tools-teacher';
const AMINAH = 'tools-aminah';
const BILAL = 'tools-bilal';
let cohortId = '';
let courseId = '';

const as = async (uid: string, role: 'admin' | 'manager' | 'student', data: unknown) =>
  ({ auth: { uid, token: { role, status: 'active' }, rawToken: await idTokenFor(uid) }, data }) as unknown as CallableRequest;

beforeEach(async () => {
  for (const c of [
    COLLECTIONS.cohorts,
    COLLECTIONS.courses,
    COLLECTIONS.enrollments,
    COLLECTIONS.students,
    COLLECTIONS.sessions,
    COLLECTIONS.attendanceRecords,
    COLLECTIONS.coursework,
    COLLECTIONS.submissions,
    COLLECTIONS.drafts,
    COLLECTIONS.grades,
    COLLECTIONS.submissionEvents,
    COLLECTIONS.courseworkTallies,
    COLLECTIONS.handouts,
    COLLECTIONS.attachmentUploads,
    COLLECTIONS.auditLog,
    COLLECTIONS.notifications,
    COLLECTIONS.cleanupTasks,
  ]) {
    const snap = await db().collection(c).get();
    await Promise.all(snap.docs.map((d) => d.ref.delete()));
  }
  ({ id: cohortId } = await createCohortRecord(ADMIN, 'Autumn'));
  ({ id: courseId } = await createCourseRecord(ADMIN, { cohortId, name: 'Hikam' }));
  await db().collection(COLLECTIONS.courses).doc(courseId).update({ managerUids: [TEACHER] });
  for (const uid of [AMINAH, BILAL]) {
    await db()
      .collection(COLLECTIONS.students)
      .doc(uid)
      .set({ displayName: uid, email: `${uid}@example.com`, role: 'student', status: 'active', createdAt: 1, createdBy: ADMIN, classes: {} } satisfies StudentDoc);
    await createEnrollmentRecord(TEACHER, { studentUid: uid, courseId });
  }
});

const get = async <T>(collection: string, id: string) => (await db().collection(collection).doc(id).get()).data() as T | undefined;
const classesOf = async (uid: string) => (await get<StudentDoc>(COLLECTIONS.students, uid))?.classes;
const entries = async (action: string) =>
  (await db().collection(COLLECTIONS.auditLog).where('action', '==', action).get()).docs.map((d) => d.data() as AuditEntryDoc);
const session = (title = 'Week 1') => createSessionRecord(TEACHER, { courseId, date: '2026-12-01', title, dueDate: '2099-01-01', notes: '' });

const submit = async (sessionId: string, attendance: Record<string, 'present' | 'absent'>) =>
  submitAttendance.run(await as(TEACHER, 'manager', { sessionId, attendance }));

describe('the classes on a student’s record', () => {
  it('follow them in, out, back, and through a rename', async () => {
    expect(await classesOf(AMINAH)).toEqual({ [courseId]: 'Hikam' });
    await applyEnrollmentActive({ studentUid: AMINAH, courseId, active: false });
    expect(await classesOf(AMINAH)).toEqual({});
    // Renamed by its teacher while Aminah is out of it: hers is right on return.
    await editCourse.run(await as(TEACHER, 'manager', { courseId, name: 'Hikam II' }));
    expect(await classesOf(AMINAH)).toEqual({});
    expect(await classesOf(BILAL)).toEqual({ [courseId]: 'Hikam II' });
    await applyEnrollmentActive({ studentUid: AMINAH, courseId, active: true });
    expect(await classesOf(AMINAH)).toEqual({ [courseId]: 'Hikam II' });
  });

  it('are there from the start for an account made with one', async () => {
    const { uid } = await createStudentAccount(TEACHER, { displayName: 'New', email: `new-${Date.now()}@example.com` }, [courseId]);
    expect(await classesOf(uid)).toEqual({ [courseId]: 'Hikam' });
    await getAuth().deleteUser(uid);
  });
});

describe('a class’s join link', () => {
  const link = 'https://zoom.us/j/99?pwd=very-secret';
  it('is set, changed and removed by its teacher, and its passcode is in no history', async () => {
    const send = async (joinUrl: string) => editCourse.run(await as(TEACHER, 'manager', { courseId, joinUrl }));
    await send(link);
    expect((await get<CourseDoc>(COLLECTIONS.courses, courseId))?.joinUrl).toBe(link);
    await send(`${link}2`);
    await send('');
    expect(await get<CourseDoc>(COLLECTIONS.courses, courseId)).not.toHaveProperty('joinUrl');
    const log = await entries('editCourse');
    expect(log.map((e) => e.detail?.joinLink).sort()).toEqual(['changed', 'removed', 'set']);
    expect(JSON.stringify(log)).not.toContain('very-secret');
  });

  it('is refused when it is not an https link, and the old one stays', async () => {
    await editCourse.run(await as(TEACHER, 'manager', { courseId, joinUrl: link }));
    await expect(editCourse.run(await as(TEACHER, 'manager', { courseId, joinUrl: 'javascript:alert(1)' }))).rejects.toThrow();
    expect((await get<CourseDoc>(COLLECTIONS.courses, courseId))?.joinUrl).toBe(link);
  });

  it('takes null as removing the link too, as its interface says', async () => {
    await editCourse.run(await as(TEACHER, 'manager', { courseId, joinUrl: link }));
    await editCourse.run(await as(TEACHER, 'manager', { courseId, joinUrl: null }));
    expect(await get<CourseDoc>(COLLECTIONS.courses, courseId)).not.toHaveProperty('joinUrl');
  });
});

describe('taking attendance back', () => {
  it('returns the session to not taken, takes the marks off the students, and keeps them in the history by name', async () => {
    const { id } = await session();
    await submit(id, { [AMINAH]: 'present', [BILAL]: 'absent' });
    const taken = (await get<SessionDoc>(COLLECTIONS.sessions, id))!;
    await clearAttendance.run(await as(TEACHER, 'manager', { sessionId: id, submittedAt: taken.attendanceSubmittedAt }));

    expect(await get<SessionDoc>(COLLECTIONS.sessions, id)).toMatchObject({ attendance: {}, attendanceSubmittedAt: null });
    expect(await get(COLLECTIONS.attendanceRecords, attendanceRecordId(AMINAH, id))).toBeUndefined();
    const [e] = await entries('clearAttendance');
    const said = describeAuditEntry(e, () => undefined).details.join(' · ');
    expect(said).toContain(AMINAH);
    expect(said).toContain(BILAL);
  });

  it('refuses a submission changed since, and a session with a recording', async () => {
    const { id } = await session();
    await submit(id, { [AMINAH]: 'present', [BILAL]: 'absent' });
    await expect(clearAttendance.run(await as(TEACHER, 'manager', { sessionId: id, submittedAt: 1 }))).rejects.toThrow(/since you opened it/);
    const { attendanceSubmittedAt } = (await get<SessionDoc>(COLLECTIONS.sessions, id))!;
    await db().collection(COLLECTIONS.sessions).doc(id).update({ recordingId: 'r1' });
    await expect(clearAttendance.run(await as(ADMIN, 'admin', { sessionId: id, submittedAt: attendanceSubmittedAt }))).rejects.toThrow(/recording/);
    expect(Object.keys((await get<SessionDoc>(COLLECTIONS.sessions, id))!.attendance)).toHaveLength(2);
  });

  it('keeps its history when the projection cleanup fails', async () => {
    const { id } = await session();
    await submit(id, { [AMINAH]: 'present' });
    const { attendanceSubmittedAt } = (await get<SessionDoc>(COLLECTIONS.sessions, id))!;
    const fdb = db();
    const original = fdb.runTransaction.bind(fdb);
    let calls = 0;
    const spy = vi.spyOn(fdb, 'runTransaction').mockImplementation(async (fn, opts) => {
      calls += 1;
      if (calls === 2) throw new Error('projection unavailable');
      return original(fn, opts);
    });
    try {
      await clearAttendance.run(await as(TEACHER, 'manager', { sessionId: id, submittedAt: attendanceSubmittedAt }));
    } finally {
      spy.mockRestore();
    }
    expect(await get<SessionDoc>(COLLECTIONS.sessions, id)).toMatchObject({ attendance: {}, attendanceSubmittedAt: null });
    expect(await entries('clearAttendance')).toHaveLength(1);
  });
});

describe('two colleagues submitting attendance at once', () => {
  it('keeps both marks instead of one overwriting the other', async () => {
    const { id } = await session();
    await Promise.all([
      submit(id, { [AMINAH]: 'present' }),
      submitAttendance.run(await as(ADMIN, 'admin', { sessionId: id, attendance: { [BILAL]: 'absent' } })),
    ]);
    expect((await get<SessionDoc>(COLLECTIONS.sessions, id))?.attendance).toMatchObject({
      [AMINAH]: 'present',
      [BILAL]: 'absent',
    });
  });
});

describe('deleting a session', () => {
  it('is its teacher’s while it is empty, and nobody’s once it is not', async () => {
    const { id: empty } = await session('Empty');
    await deleteSession.run(await as(TEACHER, 'manager', { sessionId: empty }));
    expect(await get(COLLECTIONS.sessions, empty)).toBeUndefined();
    // A failure of the post-delete projection cleanup does not lose the audit.
    const { id: another } = await session('Another empty');
    const fdb = db();
    const original = fdb.runTransaction.bind(fdb);
    let calls = 0;
    const spy = vi.spyOn(fdb, 'runTransaction').mockImplementation(async (fn, opts) => {
      calls += 1;
      if (calls === 2) throw new Error('projection unavailable');
      return original(fn, opts);
    });
    try {
      await deleteSession.run(await as(TEACHER, 'manager', { sessionId: another }));
    } finally {
      spy.mockRestore();
    }
    expect(await get(COLLECTIONS.sessions, another)).toBeUndefined();
    expect(await entries('deleteSession')).toHaveLength(2);

    const { id: taken } = await session('Taken');
    await submit(taken, { [AMINAH]: 'present', [BILAL]: 'present' });
    const { id: recorded } = await session('Recorded');
    await db().collection(COLLECTIONS.sessions).doc(recorded).update({ recordingId: 'r1' });
    for (const id of [taken, recorded]) {
      await expect(deleteSession.run(await as(ADMIN, 'admin', { sessionId: id }))).rejects.toThrow(/cannot be deleted/);
      expect(await get(COLLECTIONS.sessions, id)).toBeDefined();
    }
  });
});

describe('deleting a class', () => {
  const remove = async () => deleteCourse.run(await as(ADMIN, 'admin', { courseId }));

  it('takes an empty one, its sessions and its enrolments, and leaves its students out of it', async () => {
    await session();
    await remove();
    expect(await get(COLLECTIONS.courses, courseId)).toBeUndefined();
    expect((await db().collection(COLLECTIONS.sessions).get()).size).toBe(0);
    expect(await get(COLLECTIONS.enrollments, enrollmentId(AMINAH, courseId))).toBeUndefined();
    expect(await classesOf(AMINAH)).toEqual({});
    // Their history still says which class they left, by its name.
    const left = (await entries('setEnrollmentActive')).find((e) => e.targets?.studentUid === AMINAH);
    expect(Object.values(left?.names ?? {}).join(' ')).toContain('Hikam');
  });

  // A large class loses its record first and its sessions in parts after; a
  // register taken in between held the rest of the deletion up for good.
  it('takes no register for a class whose record is already gone', async () => {
    const { id } = await session();
    await db().collection(COLLECTIONS.courses).doc(courseId).delete();
    await expect(submitAttendance.run(await as(ADMIN, 'admin', { sessionId: id, attendance: { [AMINAH]: 'present' } }))).rejects.toThrow(
      /has been deleted/,
    );
    expect(await get(COLLECTIONS.sessions, id)).toMatchObject({ attendanceSubmittedAt: null });
  });

  it.each([
    ['a session with attendance', async () => {
      const { id } = await session();
      await submit(id, { [AMINAH]: 'present', [BILAL]: 'present' });
    }],
    ['a recording', () => db().collection(COLLECTIONS.recordings).doc('tools-rec').set({ courseId, status: 'draft' })],
    ['a draft assignment', () =>
      createCourseworkRecord(TEACHER, courseId, { title: 'Draft', instructions: '', dueDate: '2099-01-01', lateUntil: null, grading: { kind: 'scale' } })],
    ['a handout', async () => createHandout.run(await as(TEACHER, 'manager', { courseId, title: 'Notes', body: 'Read' }))],
    ['a given recording', () => db().collection(COLLECTIONS.givenRecordings).doc('tools-given').set({ courseId })],
  ] as const)('refuses one holding %s, and destroys nothing of it', async (_what, put) => {
    await put();
    await expect(remove()).rejects.toThrow(/archived but not deleted/);
    expect(await get(COLLECTIONS.courses, courseId)).toBeDefined();
    expect(await get(COLLECTIONS.enrollments, enrollmentId(AMINAH, courseId))).toBeDefined();
    await db().collection(COLLECTIONS.recordings).doc('tools-rec').delete();
    await db().collection(COLLECTIONS.givenRecordings).doc('tools-given').delete();
  });

  it('is not a teacher’s to do', async () => {
    await expect(deleteCourse.run(await as(TEACHER, 'manager', { courseId }))).rejects.toThrow();
    expect(await get(COLLECTIONS.courses, courseId)).toBeDefined();
  });
});

describe('a class too large for one transaction', () => {
  async function addRoster(courseId: string, name: string, count: number): Promise<string[]> {
    const uids = Array.from({ length: count }, (_, i) => `large-${i}`);
    for (let i = 0; i < uids.length; i += 100) {
      const batch = db().batch();
      for (const uid of uids.slice(i, i + 100)) {
        batch.set(db().collection(COLLECTIONS.students).doc(uid), {
          displayName: uid,
          email: `${uid}@example.com`,
          role: 'student',
          status: 'active',
          createdAt: 1,
          createdBy: ADMIN,
          classes: { [courseId]: name },
        });
        batch.set(db().collection(COLLECTIONS.enrollments).doc(enrollmentId(uid, courseId)), {
          studentUid: uid,
          courseId,
          cohortId,
          active: true,
          stretches: [{ from: 1, to: null }],
          enrolledBy: ADMIN,
        });
      }
      await batch.commit();
    }
    return uids;
  }

  it('renames through chunked student copies and leaves no cleanup behind', async () => {
    const { id } = await createCourseRecord(ADMIN, { cohortId, name: 'Big' });
    await db().collection(COLLECTIONS.courses).doc(id).update({ managerUids: [TEACHER] });
    await addRoster(id, 'Big', 205);
    await editCourse.run(await as(TEACHER, 'manager', { courseId: id, name: 'Bigger' }));
    expect((await get<CourseDoc>(COLLECTIONS.courses, id))?.name).toBe('Bigger');
    const students = await db().collection(COLLECTIONS.students).get();
    const ours = students.docs.filter((d) => d.id.startsWith('large-'));
    expect(ours).toHaveLength(205);
    for (const doc of ours) expect((doc.data() as StudentDoc).classes[id]).toBe('Bigger');
    expect((await db().collection(COLLECTIONS.cleanupTasks).get()).size).toBe(0);
  });

  it('deletes through chunked cleanup and takes the class off every student', async () => {
    const { id } = await createCourseRecord(ADMIN, { cohortId, name: 'Big' });
    await addRoster(id, 'Big', 105);
    await deleteCourse.run(await as(ADMIN, 'admin', { courseId: id }));
    expect(await get(COLLECTIONS.courses, id)).toBeUndefined();
    expect((await db().collection(COLLECTIONS.enrollments).where('courseId', '==', id).get()).size).toBe(0);
    const students = await db().collection(COLLECTIONS.students).get();
    for (const doc of students.docs) expect((doc.data() as StudentDoc).classes[id]).toBeUndefined();
    expect((await db().collection(COLLECTIONS.cleanupTasks).get()).size).toBe(0);
  });
});

describe('a handout', () => {
  const ID = 'toolshandout00000001';
  /** A file added to the form before anything is posted, then posted with it. */
  async function upload() {
    const start = await startAttachmentUpload.run(
      await as(TEACHER, 'manager', { target: 'handout', handoutId: ID, courseId, name: 'Notes.pdf', sizeBytes: PDF.length }),
    );
    expect((await fetch(start.url, { method: 'PUT', headers: start.headers, body: PDF })).status).toBe(200);
    return start.fileId as string;
  }
  async function postWithFile(body = '') {
    const fileId = await upload();
    await finalizeAttachment.run(await as(TEACHER, 'manager', { handoutId: ID, fileId }));
    await createHandout.run(await as(TEACHER, 'manager', { courseId, title: 'Week 1', body, id: ID, held: [fileId] }));
    return fileId;
  }
  const open = async (uid: string, fileId: string) => getAttachmentUrl.run(await as(uid, 'student', { handoutId: ID, fileId }));

  it('opens its file to a student of the class, until they leave or it is archived', async () => {
    const fileId = await postWithFile();
    const { url } = await open(AMINAH, fileId);
    expect(new Uint8Array(await (await fetch(url)).arrayBuffer())).toEqual(new Uint8Array(PDF));

    await applyEnrollmentActive({ studentUid: AMINAH, courseId, active: false });
    await expect(open(AMINAH, fileId)).rejects.toThrow(/not in that class/);
    // Even with its recordings kept open once archived.
    await applyCourseUpdate({ courseId, archived: true, archivedAccess: true });
    await expect(open(BILAL, fileId)).rejects.toThrow(/archived/);
    await expect(createHandout.run(await as(TEACHER, 'manager', { courseId, title: 'Late', body: 'x' }))).rejects.toThrow(/archived/);
    await applyCourseUpdate({ courseId, archived: false });
    expect((await open(BILAL, fileId)).url).toBeTruthy();
  });

  it('was never lost: a file added before posting is not recorded against a handout “no longer in the app”', async () => {
    await postWithFile();
    const log = (await db().collection(COLLECTIONS.auditLog).get()).docs.map((d) => describeAuditEntry(d.data() as AuditEntryDoc, () => undefined));
    expect(JSON.stringify(log)).toContain('Notes.pdf');
    expect(JSON.stringify(log)).not.toContain('a handout no longer in the app');
  });

  it('is never left with neither text nor a file', async () => {
    const fileId = await postWithFile();
    await expect(removeAttachment.run(await as(TEACHER, 'manager', { handoutId: ID, fileId }))).rejects.toThrow(/all the handout has/);
    await expect(createHandout.run(await as(TEACHER, 'manager', { courseId, title: 'Nothing', body: ' ' }))).rejects.toThrow(/some text or a file/);
    expect(Object.keys((await get<HandoutDoc>(COLLECTIONS.handouts, ID))!.files)).toEqual([fileId]);
  });

  it('posted but never answered: Post again is done once, and giving up takes nothing off it', async () => {
    const fileId = await postWithFile('Read it');
    const again = { courseId, title: 'Week 1', body: 'Read it', id: ID, held: [fileId] };
    expect((await createHandout.run(await as(TEACHER, 'manager', again))).id).toBe(ID);
    expect(await get<HandoutDoc>(COLLECTIONS.handouts, ID)).toMatchObject({ body: 'Read it', files: { [fileId]: {} } });
    expect(await entries('createHandout')).toHaveLength(1);
    // What the form does when its person leaves believing nothing was posted.
    await expect(removeAttachment.run(await as(TEACHER, 'manager', { handoutId: ID, fileId, held: true }))).rejects.toThrow(/saved, with its files/);
    expect((await open(AMINAH, fileId)).url).toBeTruthy();
    await expect(createHandout.run(await as(ADMIN, 'admin', again))).rejects.toThrow(/already posted/);
  });

  it('replaying a posted handout does not notify a student who joined later', async () => {
    const post = async () =>
      createHandout.run(await as(TEACHER, 'manager', { courseId, title: 'Week 1', body: 'Read', id: ID, held: [] }));
    await post();
    const late = `tools-late-${Date.now()}`;
    await getAuth().createUser({ uid: late, email: `${late}@example.com` });
    await db().collection(COLLECTIONS.enrollments).doc(enrollmentId(late, courseId)).set({
      studentUid: late,
      courseId,
      cohortId,
      active: true,
      stretches: [{ from: Date.now(), to: null }],
      enrolledBy: ADMIN,
    });
    await db().collection(COLLECTIONS.notifications).doc(late).collection('devices').doc('tok-late').set({
      token: 'tok-late',
      platform: 'web',
      registeredAt: 1,
    });
    await post();
    expect((await db().collection(COLLECTIONS.notifications).doc(late).collection('sent').get()).size).toBe(0);
    await getAuth().deleteUser(late);
  });

  it('never replays a handout into another class, or over a colleague’s edit, or once archived', async () => {
    const { id: other } = await createCourseRecord(ADMIN, { cohortId, name: 'Tafseer' });
    await db().collection(COLLECTIONS.courses).doc(other).update({ managerUids: [TEACHER] });
    const { id } = await createHandout.run(await as(TEACHER, 'manager', { courseId: other, title: 'Other', body: 'Class B', id: ID, held: [] }));
    // The manager teaches both classes; the id still belongs to the other one.
    await expect(
      createHandout.run(await as(TEACHER, 'manager', { courseId, title: 'Hijack', body: 'Here', id, held: [] })),
    ).rejects.toThrow(/already|posted/i);
    expect((await get<HandoutDoc>(COLLECTIONS.handouts, id))?.courseId).toBe(other);
    expect((await get<HandoutDoc>(COLLECTIONS.handouts, id))?.body).toBe('Class B');

    const { id: mine } = await createHandout.run(
      await as(TEACHER, 'manager', { courseId, title: 'Week 1', body: 'One', id: 'toolshandout00000002', held: [] }),
    );
    await updateHandout.run(await as(ADMIN, 'admin', { handoutId: mine, title: 'Week 1', body: 'Theirs', ifUnchanged: { title: 'Week 1', body: 'One' } }));
    await expect(
      createHandout.run(await as(TEACHER, 'manager', { courseId, title: 'Week 1', body: 'One', id: mine, held: [] })),
    ).rejects.toThrow(/changed/i);
    expect((await get<HandoutDoc>(COLLECTIONS.handouts, mine))?.body).toBe('Theirs');

    const { id: archived } = await createHandout.run(
      await as(TEACHER, 'manager', { courseId, title: 'Week 2', body: 'Read', id: 'toolshandout00000003', held: [] }),
    );
    await applyCourseUpdate({ courseId, archived: true });
    await expect(
      createHandout.run(await as(TEACHER, 'manager', { courseId, title: 'Week 2', body: 'Read', id: archived, held: [] })),
    ).rejects.toThrow(/archived/i);
    await applyCourseUpdate({ courseId, archived: false });
  });

  it('finishes a Save whose answer was lost, without saving it twice or blaming a colleague', async () => {
    const { id } = await createHandout.run(await as(TEACHER, 'manager', { courseId, title: 'Week 1', body: 'One' }));
    const opened = { title: 'Week 1', body: 'One' };
    await updateHandout.run(await as(ADMIN, 'admin', { handoutId: id, title: 'Week 1', body: 'Two', ifUnchanged: opened }));
    await expect(
      updateHandout.run(await as(TEACHER, 'manager', { handoutId: id, title: 'Week 1', body: 'Two', ifUnchanged: opened })),
    ).resolves.toEqual({ id });
    expect((await get<HandoutDoc>(COLLECTIONS.handouts, id))?.body).toBe('Two');
    expect(await entries('updateHandout')).toHaveLength(1);
  });

  it('refuses files on an archived handout, on removal and on a late confirmation', async () => {
    const fileId = await postWithFile('Read');
    await applyCourseUpdate({ courseId, archived: true });
    await expect(removeAttachment.run(await as(TEACHER, 'manager', { handoutId: ID, fileId }))).rejects.toThrow(/archived/i);
    expect(Object.keys((await get<HandoutDoc>(COLLECTIONS.handouts, ID))!.files)).toEqual([fileId]);
    const start = await startAttachmentUpload.run(
      await as(TEACHER, 'manager', { target: 'handout', handoutId: ID, courseId, name: 'Notes.pdf', sizeBytes: PDF.length }),
    ).catch(() => null);
    // Start is refused already while archived; a file started before archiving is refused at finalize.
    expect(start).toBeNull();
    await applyCourseUpdate({ courseId, archived: false });
    const late = await startAttachmentUpload.run(
      await as(TEACHER, 'manager', { target: 'handout', handoutId: ID, courseId, name: 'More.pdf', sizeBytes: PDF.length }),
    );
    expect((await fetch(late.url, { method: 'PUT', headers: late.headers, body: PDF })).status).toBe(200);
    await applyCourseUpdate({ courseId, archived: true });
    await expect(
      finalizeAttachment.run(await as(TEACHER, 'manager', { handoutId: ID, fileId: late.fileId })),
    ).rejects.toThrow(/archived/i);
    expect(Object.keys((await get<HandoutDoc>(COLLECTIONS.handouts, ID))!.files)).toEqual([fileId]);
    await applyCourseUpdate({ courseId, archived: false });
  });

  it('answers a missing handout’s file request as not found, not an internal error', async () => {
    await expect(
      getAttachmentUrl.run(await as(AMINAH, 'student', { handoutId: 'no-such-handout', fileId: 'f', studentUid: AMINAH })),
    ).rejects.toMatchObject({ code: 'not-found' });
  });

  it('refuses a late file started under another course when the handout’s own course is archived', async () => {
    const { id: other } = await createCourseRecord(ADMIN, { cohortId, name: 'Tafseer' });
    await db().collection(COLLECTIONS.courses).doc(other).update({ managerUids: [TEACHER] });
    const id = 'toolshandout00000004';
    const start = await startAttachmentUpload.run(
      await as(TEACHER, 'manager', { target: 'handout', handoutId: id, courseId, name: 'Notes.pdf', sizeBytes: PDF.length }),
    );
    expect((await fetch(start.url, { method: 'PUT', headers: start.headers, body: PDF })).status).toBe(200);
    await createHandout.run(await as(TEACHER, 'manager', { courseId: other, title: 'Week 1', body: 'Read', id, held: [] }));
    await applyCourseUpdate({ courseId: other, archived: true });
    await expect(
      finalizeAttachment.run(await as(TEACHER, 'manager', { handoutId: id, fileId: start.fileId })),
    ).rejects.toThrow(/archived/i);
    expect((await get<HandoutDoc>(COLLECTIONS.handouts, id))!.files).toEqual({});
    await applyCourseUpdate({ courseId: other, archived: false });
  });

  it('is left with one of two files, when both are taken off at once', async () => {
    const one = await postWithFile();
    const two = await upload();
    await finalizeAttachment.run(await as(TEACHER, 'manager', { handoutId: ID, fileId: two }));
    const off = async (fileId: string) => removeAttachment.run(await as(TEACHER, 'manager', { handoutId: ID, fileId }));
    const both = await Promise.allSettled([off(one), off(two)]);
    expect(both.some((r) => r.status === 'rejected')).toBe(true);
    expect(Object.keys((await get<HandoutDoc>(COLLECTIONS.handouts, ID))!.files)).toHaveLength(1);
  });

  it('takes its files with it when its teacher deletes it', async () => {
    const fileId = await postWithFile();
    const key = (await get<HandoutDoc>(COLLECTIONS.handouts, ID))!.files[fileId].storageKey;
    expect(await objectExists(key)).toBe(true);
    await deleteHandout.run(await as(TEACHER, 'manager', { handoutId: ID }));
    expect(await get(COLLECTIONS.handouts, ID)).toBeUndefined();
    expect(await objectExists(key)).toBe(false);
  });

  it('keeps a colleague’s edit made under an open form', async () => {
    const { id } = await createHandout.run(await as(TEACHER, 'manager', { courseId, title: 'Week 1', body: 'One' }));
    const opened = { title: 'Week 1', body: 'One' };
    await updateHandout.run(await as(ADMIN, 'admin', { handoutId: id, title: 'Week 1', body: 'Theirs', ifUnchanged: opened }));
    await expect(updateHandout.run(await as(TEACHER, 'manager', { handoutId: id, title: 'Week 1', body: 'Mine', ifUnchanged: opened }))).rejects.toThrow(/Someone else/);
    expect((await get<HandoutDoc>(COLLECTIONS.handouts, id))?.body).toBe('Theirs');
  });
});

describe('an assignment save replayed after a lost answer', () => {
  const draftFields = { title: 'Week 2', instructions: '', dueDate: '2099-01-01', lateUntil: null, grading: { kind: 'scale' as const } };

  it('never writes over another class’s draft by passing its id', async () => {
    const { id: other } = await createCourseRecord(ADMIN, { cohortId, name: 'Tafseer' });
    await db().collection(COLLECTIONS.courses).doc(other).update({ managerUids: [TEACHER] });
    const { id: draft } = await createCourseworkRecord(TEACHER, other, draftFields);
    await expect(
      createCoursework.run(await as(TEACHER, 'manager', { courseId, ...draftFields, title: 'Hijack', id: draft, held: [] })),
    ).rejects.toThrow(/already/i);
    expect((await db().collection(COLLECTIONS.coursework).doc(draft).get()).data()?.title).toBe('Week 2');
  });

  it('is done once when the same form saves the same draft again', async () => {
    const id = 'toolscoursework00001';
    const req = await as(TEACHER, 'manager', { courseId, ...draftFields, id, held: [] });
    expect((await createCoursework.run(req)).id).toBe(id);
    expect((await createCoursework.run(await as(TEACHER, 'manager', { courseId, ...draftFields, id, held: [] }))).id).toBe(id);
    expect(await entries('createCoursework')).toHaveLength(1);
    await expect(
      createCoursework.run(await as(TEACHER, 'manager', { courseId, ...draftFields, title: 'Changed', id, held: [] })),
    ).rejects.toThrow(/already/i);
  });

  it('a manager delete refused by work started at that moment destroys no open submission', async () => {
    const id = 'toolscoursework00003';
    await createCoursework.run(await as(TEACHER, 'manager', { courseId, ...draftFields, title: 'Posted', id, held: [] }));
    await postCourseworkRecord(TEACHER, id);
    const fdb = db();
    const original = fdb.runTransaction.bind(fdb);
    const spy = vi.spyOn(fdb, 'runTransaction').mockImplementation(async (fn, opts) => {
      if (!(await fdb.collection(COLLECTIONS.drafts).doc(`${AMINAH}_${id}`).get()).exists) {
        await fdb.collection(COLLECTIONS.drafts).doc(`${AMINAH}_${id}`).set({
          studentUid: AMINAH,
          courseworkId: id,
          courseId,
          note: 'Started just then',
          files: {},
          updatedAt: 1,
        });
      }
      return original(fn, opts);
    });
    try {
      await expect(deleteCourseworkRecord(id, false)).rejects.toThrow(/only an admin/);
    } finally {
      spy.mockRestore();
    }
    expect((await db().collection(COLLECTIONS.coursework).doc(id).get()).exists).toBe(true);
    expect((await db().collection(COLLECTIONS.submissions).where('courseworkId', '==', id).get()).size).toBeGreaterThan(0);
  });

  it('replays a draft whose due date has passed since it was saved', async () => {
    const id = 'toolscoursework00002';
    await createCoursework.run(await as(TEACHER, 'manager', { courseId, ...draftFields, id, held: [] }));
    await db().collection(COLLECTIONS.coursework).doc(id).update({ dueDate: '2020-01-01', lateUntil: null });
    const res = await createCoursework.run(
      await as(TEACHER, 'manager', { courseId, ...draftFields, dueDate: '2020-01-01', lateUntil: null, id, held: [] }),
    );
    expect(res.id).toBe(id);
    expect(await entries('createCoursework')).toHaveLength(1);
  });
});

describe('a deferred coursework reconcile', () => {
  it('is finished by the daily cleanup sweep', async () => {
    const { id } = await createCourseworkRecord(TEACHER, courseId, {
      title: 'Reflection',
      instructions: '',
      dueDate: '2099-01-01',
      lateUntil: null,
      grading: { kind: 'scale' },
    });
    await postCourseworkRecord(TEACHER, id);
    const sub = db().collection(COLLECTIONS.submissions).doc(submissionId(AMINAH, id));
    expect((await sub.get()).exists).toBe(true);
    await sub.delete();
    const task = db().collection(COLLECTIONS.cleanupTasks).doc();
    await task.set({ reconcileCoursework: { courseId, studentUid: AMINAH } });
    await sweepCleanupTasks();
    expect((await sub.get()).exists).toBe(true);
    expect((await task.get()).exists).toBe(false);
  });
});

describe('cleanup tasks for class writes', () => {
  it('finishes a chunked class rename left for the sweep', async () => {
    await db().collection(COLLECTIONS.courses).doc(courseId).update({ name: 'Renamed' });
    // The student copy is still behind, as after a failed chunked rename.
    expect((await get<StudentDoc>(COLLECTIONS.students, AMINAH))?.classes[courseId]).toBe('Hikam');
    const task = db().collection(COLLECTIONS.cleanupTasks).doc();
    await task.set({ syncCourseName: { courseId } });
    await sweepCleanupTasks();
    expect((await get<StudentDoc>(COLLECTIONS.students, AMINAH))?.classes[courseId]).toBe('Renamed');
    expect((await task.get()).exists).toBe(false);
  });

  it('finishes a chunked class delete left for the sweep', async () => {
    const { id } = await createCourseRecord(ADMIN, { cohortId, name: 'Gone' });
    const late = 'tools-left-behind';
    await db().collection(COLLECTIONS.students).doc(late).set({
      displayName: late,
      email: `${late}@example.com`,
      role: 'student',
      status: 'active',
      createdAt: 1,
      createdBy: ADMIN,
      classes: { [id]: 'Gone' },
    });
    await db().collection(COLLECTIONS.enrollments).doc(enrollmentId(late, id)).set({
      studentUid: late,
      courseId: id,
      cohortId,
      active: true,
      stretches: [{ from: 1, to: null }],
      enrolledBy: ADMIN,
    });
    await db().collection(COLLECTIONS.courses).doc(id).delete();
    const task = db().collection(COLLECTIONS.cleanupTasks).doc();
    await task.set({ deleteCourse: { courseId: id } });
    await sweepCleanupTasks();
    expect((await get(COLLECTIONS.enrollments, enrollmentId(late, id)))).toBeUndefined();
    expect((await get<StudentDoc>(COLLECTIONS.students, late))?.classes[id]).toBeUndefined();
    expect((await task.get()).exists).toBe(false);
  });
});

describe('a first sign-in', () => {
  it('is kept on the student’s record and in their history, once', async () => {
    await noteFirstSignIn(AMINAH, 1000);
    await noteFirstSignIn(AMINAH, 2000);
    expect((await get<StudentDoc>(COLLECTIONS.students, AMINAH))?.firstSignedInAt).toBe(1000);
    expect((await entries('firstSignIn')).map((e) => [e.at, e.targets?.studentUid])).toEqual([[1000, AMINAH]]);
  });

  it('never throws, so it never keeps a student out', async () => {
    await expect(noteFirstSignIn('nobody-at-all')).resolves.toBeUndefined();
  });

  it('is recorded by the signed-in student through the callable, not the auth gate', async () => {
    await recordFirstSignIn.run(await as(AMINAH, 'student', {}));
    const student = await get<StudentDoc>(COLLECTIONS.students, AMINAH);
    expect(typeof student?.firstSignedInAt).toBe('number');
    expect((await entries('firstSignIn')).map((e) => e.targets?.studentUid)).toEqual([AMINAH]);
    await expect(recordFirstSignIn.run(await as(TEACHER, 'manager', {}))).rejects.toMatchObject({
      code: 'permission-denied',
    });
  });
});

describe('importing students', () => {
  const FRESH = 'tools-fresh@example.com';
  const THERE = 'tools-there@example.com';
  let thereUid = '';
  beforeEach(async () => {
    for (const email of [FRESH, THERE]) {
      const user = await getAuth().getUserByEmail(email).catch(() => null);
      if (user) await getAuth().deleteUser(user.uid);
    }
    ({ uid: thereUid } = await createStudentAccount(ADMIN, { displayName: 'KHADIJA', email: THERE }));
  });
  const run = async (students: { email: string; name: string; renameFrom: string | null }[], courseIds: string[], uid = TEACHER) =>
    (await importStudents.run(await as(uid, uid === ADMIN ? 'admin' : 'manager', { students, courseIds }))).results;

  it('says who is already there before anything is done, and does nothing', async () => {
    const { accounts } = (await checkStudentImport.run(await as(TEACHER, 'manager', { emails: [FRESH, THERE] }))) as { accounts: ImportAccount[] };
    expect(accounts).toEqual([{ email: THERE, kind: 'student', uid: thereUid, name: 'KHADIJA', classes: {} }]);
    expect(await getAuth().getUserByEmail(FRESH).catch(() => null)).toBeNull();
  });

  it('makes the new account, renames the old one, enrols both, and is safe to run again', async () => {
    const { id: second } = await createCourseRecord(ADMIN, { cohortId, name: 'Tafseer' });
    const students = [
      { email: FRESH, name: 'Fatima Ahmed', renameFrom: null },
      { email: THERE, name: 'Khadija Omar', renameFrom: 'KHADIJA' },
    ];
    const first = await run(students, [courseId, second], ADMIN);
    expect(first.map((r) => [r.created, r.renamed, r.enrolled.length, r.problem])).toEqual([[true, false, 2, null], [false, true, 2, null]]);
    const fresh = await getAuth().getUserByEmail(FRESH);
    expect(await classesOf(fresh.uid)).toEqual({ [courseId]: 'Hikam', [second]: 'Tafseer' });
    expect(await classesOf(thereUid)).toEqual({ [courseId]: 'Hikam', [second]: 'Tafseer' });
    expect((await get<StudentDoc>(COLLECTIONS.students, thereUid))?.displayName).toBe('Khadija Omar');
    expect((await getAuth().getUser(thereUid)).displayName).toBe('Khadija Omar');
    // Each student's own history holds it, as if it had been done one at a time.
    expect((await entries('createStudent')).map((e) => e.targets?.studentUid)).toEqual([fresh.uid]);
    expect((await entries('createEnrollment')).filter((e) => e.targets?.studentUid === thereUid)).toHaveLength(2);
    expect((await entries('renameStudent'))[0].detail).toMatchObject({ previousName: 'KHADIJA', name: 'Khadija Omar' });

    const again = await run(students, [courseId, second], ADMIN);
    expect(again.map((r) => [r.created, r.renamed, r.enrolled.length])).toEqual([[false, false, 0], [false, false, 0]]);
    expect(await entries('createStudent')).toHaveLength(1);
  });

  it('adding one student into several classes reads the same in their history', async () => {
    const { id: second } = await createCourseRecord(ADMIN, { cohortId, name: 'Tafseer' });
    const { uid } = (await createStudent.run(
      await as(ADMIN, 'admin', { displayName: 'Fatima Ahmed', email: FRESH, courseIds: [courseId, second] }),
    )) as { uid: string };
    expect(await classesOf(uid)).toEqual({ [courseId]: 'Hikam', [second]: 'Tafseer' });
    expect((await entries('createStudent')).map((e) => [e.courseId, e.targets?.studentUid])).toEqual([[null, uid]]);
    const joined = (await entries('createEnrollment')).filter((e) => e.targets?.studentUid === uid);
    expect(new Set(joined.map((e) => e.courseId))).toEqual(new Set([courseId, second]));
  });

  it('a class deleted or renamed while the account is being made is neither joined nor misnamed', async () => {
    const auth = getAuth();
    const createUser = auth.createUser.bind(auth);
    const meanwhile = (change: () => Promise<unknown>) =>
      vi.spyOn(auth, 'createUser').mockImplementationOnce(async (p: CreateRequest) => {
        const user = await createUser(p);
        await change();
        return user;
      });
    meanwhile(async () => editCourse.run(await as(TEACHER, 'manager', { courseId, name: 'Hikam II' })));
    const { uid } = await createStudentAccount(ADMIN, { displayName: 'Fatima', email: FRESH }, [courseId]);
    expect(await classesOf(uid)).toEqual({ [courseId]: 'Hikam II' });

    await auth.deleteUser(uid);
    const { id: doomed } = await createCourseRecord(ADMIN, { cohortId, name: 'Tafseer' });
    meanwhile(() => db().collection(COLLECTIONS.courses).doc(doomed).delete());
    await expect(createStudentAccount(ADMIN, { displayName: 'Fatima', email: FRESH }, [doomed])).rejects.toThrow(/No such course/);
    expect(await auth.getUserByEmail(FRESH).catch(() => null)).toBeNull();
    expect((await db().collection(COLLECTIONS.enrollments).where('courseId', '==', doomed).get()).size).toBe(0);
  });

  it('a new name that only half took is asked about, and finished, by the next run', async () => {
    const auth = getAuth();
    vi.spyOn(auth, 'updateUser').mockRejectedValueOnce(new Error('Auth is down'));
    const rename = [{ email: THERE, name: 'Khadija Omar', renameFrom: 'KHADIJA' }];
    expect((await run(rename, []))[0].problem).toMatch(/went wrong/);
    // The next run compares the sheet with this, and asks again.
    const { accounts } = (await checkStudentImport.run(await as(TEACHER, 'manager', { emails: [THERE] }))) as { accounts: ImportAccount[] };
    expect(accounts[0]).toMatchObject({ name: 'KHADIJA' });
    expect((await run(rename, []))[0]).toMatchObject({ renamed: true, problem: null });
    expect((await auth.getUser(thereUid)).displayName).toBe('Khadija Omar');
    expect(await entries('renameStudent')).toHaveLength(1);
  });

  it('a teacher adds a student to the classes they run, and makes nobody when one is not theirs', async () => {
    const { id: theirs } = await createCourseRecord(ADMIN, { cohortId, name: 'Tafseer' });
    const add = async (courseIds: string[]) =>
      createStudent.run(await as(TEACHER, 'manager', { displayName: 'Fatima Ahmed', email: FRESH, courseIds }));
    await expect(add([courseId, theirs])).rejects.toMatchObject({ code: 'permission-denied' });
    expect(await getAuth().getUserByEmail(FRESH).catch(() => null)).toBeNull();
    await add([courseId]);
    expect(await classesOf((await getAuth().getUserByEmail(FRESH)).uid)).toEqual({ [courseId]: 'Hikam' });
  });

  it('keeps a name changed by someone else since the question was asked', async () => {
    await db().collection(COLLECTIONS.students).doc(thereUid).update({ displayName: 'Khadijah Umar' });
    const [r] = await run([{ email: THERE, name: 'Khadija Omar', renameFrom: 'KHADIJA' }], [courseId]);
    expect(r).toMatchObject({ renamed: false, problemCode: 'name-moved', enrolled: [courseId] });
    expect(r.problem).toMatch(/changed by someone else/);
    expect((await get<StudentDoc>(COLLECTIONS.students, thereUid))?.displayName).toBe('Khadijah Umar');
    // Retrying the same import converges: the note stays, but nothing is left
    // unfinished by it (the class is already joined).
    const [again] = await run([{ email: THERE, name: 'Khadija Omar', renameFrom: 'KHADIJA' }], [courseId]);
    expect(again).toMatchObject({ problemCode: 'name-moved', enrolled: [] });
  });

  it('leaves a disabled account as it is, and goes on with the rest', async () => {
    await db().collection(COLLECTIONS.students).doc(thereUid).update({ status: 'disabled' });
    const results = await run(
      [
        { email: THERE, name: 'Khadija Omar', renameFrom: 'KHADIJA' },
        { email: FRESH, name: 'Fatima Ahmed', renameFrom: null },
      ],
      [courseId],
    );
    expect(results.map((r) => [r.problem !== null, r.created])).toEqual([[true, false], [false, true]]);
    expect(await classesOf(thereUid)).toEqual({});
  });

  it('makes nobody when one of the classes is not the caller’s', async () => {
    const { id: theirs } = await createCourseRecord(ADMIN, { cohortId, name: 'Not yours' });
    await expect(run([{ email: FRESH, name: 'Fatima Ahmed', renameFrom: null }], [courseId, theirs])).rejects.toThrow();
    expect(await getAuth().getUserByEmail(FRESH).catch(() => null)).toBeNull();
  });

  it('does not enrol into a class archived after the account is made, and says so on the row', async () => {
    const auth = getAuth();
    const createUser = auth.createUser.bind(auth);
    vi.spyOn(auth, 'createUser').mockImplementationOnce(async (p: CreateRequest) => {
      const user = await createUser(p);
      await applyCourseUpdate({ courseId, archived: true });
      return user;
    });
    const [r] = await run([{ email: FRESH, name: 'Fatima Ahmed', renameFrom: null }], [courseId], ADMIN);
    expect(r).toMatchObject({ created: true, enrolled: [], problem: expect.stringMatching(/archived/) });
    const uid = (await getAuth().getUserByEmail(FRESH)).uid;
    expect(await classesOf(uid)).toEqual({});
    expect((await db().collection(COLLECTIONS.enrollments).where('studentUid', '==', uid).get()).empty).toBe(true);
  });

  it('flags a link that could not be sent even when looking the new account up failed', async () => {
    const auth = getAuth();
    const setClaims = auth.setCustomUserClaims.bind(auth);
    const spy = vi.spyOn(auth, 'setCustomUserClaims').mockImplementationOnce(async (uid, claims) => {
      await setClaims(uid, claims);
      await auth.deleteUser(uid);
    });
    const [r] = await run([{ email: FRESH, name: 'Fatima Ahmed', renameFrom: null }], [], ADMIN);
    spy.mockRestore();
    expect(r).toMatchObject({ created: true, emailSent: false, problem: null });
    expect((await entries('createStudent'))[0].detail).toMatchObject({ email: FRESH, mail: 'failed' });
  });

  it('refuses a class archived as an account is made with it, leaving no account behind', async () => {
    const { id: doomed } = await createCourseRecord(ADMIN, { cohortId, name: 'Tafseer' });
    const auth = getAuth();
    const createUser = auth.createUser.bind(auth);
    vi.spyOn(auth, 'createUser').mockImplementationOnce(async (p: CreateRequest) => {
      const user = await createUser(p);
      await applyCourseUpdate({ courseId: doomed, archived: true });
      return user;
    });
    await expect(createStudentAccount(ADMIN, { displayName: 'Fatima', email: FRESH }, [doomed])).rejects.toThrow(/archived/);
    expect(await getAuth().getUserByEmail(FRESH).catch(() => null)).toBeNull();
  });
});
