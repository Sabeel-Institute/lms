import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';
import type { CallableRequest } from 'firebase-functions/v2/https';
import { Client as CurrentClient, StreamableHTTPClientTransport as CurrentTransport } from '@modelcontextprotocol/client';
// The library assistants connected with before the current version: a genuine old client.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server';
import {
  COLLECTIONS,
  EMULATOR_PROJECT_ID,
  INSTITUTE_TIMEZONE,
  addDays,
  assignmentId,
  handoutFileKey,
  progressId,
  submissionId,
  todayInZone,
  workFileKey,
  type AttachmentFile,
  type DraftDoc,
  type HandoutDoc,
  type RecordingDoc,
  type StudentDoc,
  type ZoomMeetingListing,
} from '@sabeel/shared';
import { applyCohortArchived, createCohortRecord } from '../../src/cohorts';
import { createCourseRecord } from '../../src/courses';
import { createCourseworkRecord, handInWork, postCourseworkRecord, returnWorkRecord, saveGradeRecord } from '../../src/coursework';
import { createEnrollmentRecord } from '../../src/enrollments';
import { giveRecording } from '../../src/given';
import type { Reader } from '../../src/mcpAccess';
import { MCP_READS } from '../../src/mcpRecords';
import { registerTools } from '../../src/mcpTools';
import { createSessionRecord, submitAttendance } from '../../src/sessions';
import { shutOutAccount } from '../../src/shutOut';
import { zoomClient } from '../../src/zoom';
import { WORD } from '../documentSamples';
import { withAudio } from '../mediaFixtures';
import { idTokenFor } from './emulatorToken';
import { eventually } from './eventually';
import { putObject } from './mediaObjects';

/**
 * AN ASSISTANT READING THE LMS FOR A TEACHER. The promises, in a teacher's
 * words: "I sign in with Google and it reads as me, until I am no longer
 * staff; it can answer what I would open the app to find out, in one or two
 * questions, with the app's own figures; it never shows what a student has
 * not handed in; and it can change nothing".
 *
 * Signing in and the workbook's download are driven over HTTP against the
 * Functions emulator, as an assistant does. The tools are driven through the
 * MCP client in this process, so Zoom can be stood in for.
 */

const db = () => getFirestore();
const today = todayInZone(INSTITUTE_TIMEZONE);
const inDays = (n: number) => addDays(today, n);

const ADMIN = 'mcp-admin';
const TEACHER = 'mcp-teacher';
const COLLEAGUE = 'mcp-colleague';
const AMINAH = 'mcp-aminah';
const BILAL = 'mcp-bilal';
/** In a colleague's course alone, and known by the first and last of his three names. */
const KHAN = 'mcp-khan';
const COURSE = 'Mcp Hikam';

const ids = { cohort: '', course: '', other: '', oldCourse: '', taken: '', untaken: '', coming: '', recording: 'mcp-recording', work: '', recitation: '', handout: 'mcp-handout' };

const callable = async (uid: string, role: 'admin' | 'manager', data: unknown) =>
  ({ auth: { uid, token: { role, status: 'active' }, rawToken: await idTokenFor(uid) }, data }) as unknown as CallableRequest;

async function staff(uid: string, role: 'admin' | 'manager', name: string) {
  await getAuth().deleteUser(uid).catch(() => undefined);
  await getAuth().createUser({ uid, email: `${uid}@oursabeel.com`, displayName: name });
  await getAuth().setCustomUserClaims(uid, { role, status: 'active' });
  await db()
    .collection(COLLECTIONS.staffUsers)
    .doc(uid)
    .set({ displayName: name, email: `${uid}@oursabeel.com`, photoUrl: null, role, status: 'active', createdAt: 1 });
}
async function student(uid: string, name: string) {
  await getAuth().deleteUser(uid).catch(() => undefined);
  await getAuth().createUser({ uid, email: `${uid}@example.com` });
  await getAuth().setCustomUserClaims(uid, { role: 'student', status: 'active' });
  await db()
    .collection(COLLECTIONS.students)
    .doc(uid)
    .set({ displayName: name, email: `${uid}@example.com`, role: 'student', status: 'active', createdAt: 1, createdBy: ADMIN, classes: {} } satisfies StudentDoc);
}

/** A one-page PDF that says `words`, as a student's exported essay does. */
const pdfSaying = (words: string) => {
  const stream = `BT /F1 12 Tf 72 720 Td (${words}) Tj ET`;
  return new TextEncoder().encode(
    `%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n` +
      `3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj\n` +
      `4 0 obj<</Length ${stream.length}>>stream\n${stream}\nendstream endobj\n` +
      `5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n`,
  );
};
async function file(id: string, name: string, contentType: AttachmentFile['contentType'], storageKey: string, bytes: Uint8Array): Promise<AttachmentFile> {
  await putObject(storageKey, bytes, contentType);
  return { id, name, contentType, sizeBytes: bytes.length, durationSec: null, storageKey, addedAt: 1 };
}

beforeAll(async () => {
  if (getApps().length === 0) initializeApp({ projectId: EMULATOR_PROJECT_ID });
  // An institute of its own: these tools read every student and course there
  // is, and the other suites leave theirs, half of them mere stand-ins.
  for (const c of [...MCP_READS, COLLECTIONS.auditLog, COLLECTIONS.zoomImports]) {
    const { docs } = await db().collection(c).get();
    await Promise.all(docs.map((d) => d.ref.delete()));
  }
  await staff(ADMIN, 'admin', 'Mcp Admin');
  await staff(TEACHER, 'manager', 'Mcp Teacher');
  await staff(COLLEAGUE, 'manager', 'Mcp Colleague');
  await student(AMINAH, 'Aminah Mcp');
  await student(BILAL, 'Bilal Mcp');
  await student(KHAN, 'Ahmed Raza Khán');
  await db().collection(COLLECTIONS.students).doc(AMINAH).update({ firstSignedInAt: Date.parse('2026-09-01T18:00:00Z') });

  // Last term: the same course name, archived with its cohort.
  const old = await createCohortRecord(ADMIN, 'Mcp Spring');
  ids.oldCourse = (await createCourseRecord(ADMIN, { cohortId: old.id, name: COURSE })).id;
  await createEnrollmentRecord(ADMIN, { studentUid: AMINAH, courseId: ids.oldCourse });
  // Its last essay, which she never handed in.
  const essayOf = (title: string) =>
    ({ title, instructions: 'A page.', dueDate: inDays(3), lateUntil: inDays(10), grading: { kind: 'points', outOf: 10 } }) as never;
  await postCourseworkRecord(TEACHER, (await createCourseworkRecord(TEACHER, ids.oldCourse, essayOf('Final essay'))).id);
  await applyCohortArchived({ cohortId: old.id, archived: true });

  ids.cohort = (await createCohortRecord(ADMIN, 'Mcp Autumn')).id;
  ids.course = (await createCourseRecord(ADMIN, { cohortId: ids.cohort, name: COURSE })).id;
  ids.other = (await createCourseRecord(ADMIN, { cohortId: ids.cohort, name: 'Mcp Tafseer' })).id;
  await db().collection(COLLECTIONS.courses).doc(ids.course).update({ managerUids: [TEACHER], joinUrl: 'https://zoom.us/j/99?pwd=x' });
  await db().collection(COLLECTIONS.courses).doc(ids.other).update({ managerUids: [COLLEAGUE] });
  for (const uid of [AMINAH, BILAL]) {
    await createEnrollmentRecord(ADMIN, { studentUid: uid, courseId: ids.course });
    // In the class since before its first session, as a term goes.
    await db().collection(COLLECTIONS.enrollments).doc(`${uid}_${ids.course}`).update({ stretches: [{ from: 1, to: null }] });
  }

  await createEnrollmentRecord(ADMIN, { studentUid: KHAN, courseId: ids.other });
  ids.recitation = (await createCourseworkRecord(COLLEAGUE, ids.other, essayOf('Recitation'))).id;
  await postCourseworkRecord(COLLEAGUE, ids.recitation);

  const session = (courseId: string, date: string, title: string) =>
    createSessionRecord(TEACHER, { courseId, date, title, dueDate: inDays(5), notes: '' }).then((s) => s.id);
  ids.taken = await session(ids.course, inDays(-10), 'Patience');
  ids.untaken = await session(ids.course, inDays(-2), 'Gratitude');
  ids.coming = await session(ids.course, inDays(5), 'Sincerity');
  await session(ids.other, inDays(-3), 'Al-Fatihah');

  await db()
    .collection(COLLECTIONS.recordings)
    .doc(ids.recording)
    .set({
      sessionId: ids.taken,
      courseId: ids.course,
      cohortId: ids.cohort,
      title: 'Patience',
      notes: '',
      date: inDays(-10),
      status: 'published',
      source: 'manual',
      ...withAudio(ids.recording),
      createdAt: 1,
      createdBy: TEACHER,
      updatedAt: 1,
      publishedAt: 1,
    } satisfies RecordingDoc);
  await putObject(`media/${ids.recording}/audio1`, new Uint8Array(64));
  await db().collection(COLLECTIONS.sessions).doc(ids.taken).update({ recordingId: ids.recording });
  await submitAttendance.run(await callable(TEACHER, 'manager', { sessionId: ids.taken, attendance: { [AMINAH]: 'excused', [BILAL]: 'present' } }));
  // The trigger grants the excused student the recording, a moment later.
  await eventually(
    async () => (await db().collection(COLLECTIONS.assignments).doc(assignmentId(AMINAH, ids.recording)).get()).exists,
    (there) => there,
  );
  await db()
    .collection(COLLECTIONS.listeningProgress)
    .doc(progressId(AMINAH, ids.recording))
    .set({ studentUid: AMINAH, recordingId: ids.recording, courseId: ids.course, listenedMs: 900_000, sittings: { a: 900_000 }, sitting: 'a', updatedAt: Date.now() });
  await giveRecording.run(await callable(TEACHER, 'manager', { recordingId: ids.recording, studentUid: BILAL, openUntil: inDays(4), expect: null }));

  // An assignment: Aminah's is handed in, graded and returned; Bilal has only a draft.
  ids.work = (
    await createCourseworkRecord(TEACHER, ids.course, {
      title: 'Reflect on patience',
      instructions: 'A page on **sabr**.',
      dueDate: inDays(3),
      lateUntil: inDays(10),
      grading: { kind: 'points', outOf: 10 },
    } as never)
  ).id;
  await postCourseworkRecord(TEACHER, ids.work);
  const essay = await file('essay1', 'My reflection.pdf', 'application/pdf', workFileKey(AMINAH, ids.work, 'essay1'), pdfSaying('Patience is at the first stroke'));
  const draft = (uid: string, note: string, files: Record<string, AttachmentFile> = {}) =>
    db()
      .collection(COLLECTIONS.drafts)
      .doc(submissionId(uid, ids.work))
      .set({ studentUid: uid, courseworkId: ids.work, courseId: ids.course, note, files, updatedAt: Date.now() } satisfies DraftDoc);
  await draft(AMINAH, 'Sabr is light.', { essay1: essay });
  await handInWork(AMINAH, ids.work);
  await saveGradeRecord(TEACHER, { courseworkId: ids.work, studentUid: AMINAH, grade: { points: 8.5 }, feedback: 'Thoughtful. Cite the hadith.' });
  await returnWorkRecord(ids.work, [AMINAH], null);
  await draft(BILAL, 'UNSENT DRAFT WORDS');

  const notes = await file('notes1', 'Week 2.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', handoutFileKey(ids.handout, 'notes1'), WORD);
  await db()
    .collection(COLLECTIONS.handouts)
    .doc(ids.handout)
    .set({ courseId: ids.course, cohortId: ids.cohort, title: 'Reading list', body: 'Chapters 1 to 3.', files: { notes1: notes }, createdAt: 5, createdBy: TEACHER, updatedAt: 5 } satisfies HandoutDoc);
}, 120_000);

afterEach(() => vi.restoreAllMocks());

const TEACHER_READS: Reader = { uid: TEACHER, name: 'Mcp Teacher', email: `${TEACHER}@oursabeel.com`, admin: false };
const ADMIN_READS: Reader = { uid: ADMIN, name: 'Mcp Admin', email: `${ADMIN}@oursabeel.com`, admin: true };

interface Answer {
  /** Every text part, parsed where it is JSON. */
  parts: unknown[];
  raw: string;
  isError: boolean;
}

async function connected(reader: Reader) {
  const server = new McpServer({ name: 'test', version: '1' });
  registerTools(server, z, reader, 'http://base');
  const client = new CurrentClient({ name: 'test', version: '1' });
  const [here, there] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(there), client.connect(here)]);
  return client;
}
async function ask(reader: Reader, tool: string, args: Record<string, unknown> = {}): Promise<Answer> {
  const client = await connected(reader);
  const r = (await client.callTool({ name: tool, arguments: args })) as { content: { type: string; text?: string }[]; isError?: boolean };
  await client.close();
  const texts = r.content.flatMap((c) => (c.text === undefined ? [] : [c.text]));
  const parts = texts.map((t) => {
    try {
      return JSON.parse(t) as unknown;
    } catch {
      return t;
    }
  });
  return { parts, raw: texts.join('\n'), isError: r.isError === true };
}
// The answers are read as an assistant reads them: loose JSON, not our types.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const answer = async (reader: Reader, tool: string, args: Record<string, unknown> = {}): Promise<any> => {
  const a = await ask(reader, tool, args);
  expect(a.isError, a.raw).toBe(false);
  return a.parts[0];
};

describe('what a teacher asks, answered in one call', () => {
  it('what is on my to-do, what is due soon and who has not handed it in', async () => {
    const w = await answer(TEACHER_READS, 'whats_waiting');
    expect(w.covers).toEqual([COURSE]);
    expect(w.to_do).toContainEqual(expect.objectContaining({ what: 'attendance not taken', urgent: true, title: 'Gratitude', detail: 'Met 2 days ago', recording: 'missing' }));
    expect(w.open_assignments).toEqual([
      expect.objectContaining({ title: 'Reflect on patience', days_until_due: 3, students: 2, not_handed_in: ['Bilal Mcp'] }),
    ]);
    expect(w.open_recordings).toEqual([expect.objectContaining({ session: 'Patience', days_left: 5, required: 1, not_finished: ['Aminah Mcp'] })]);
    expect(w.upcoming_sessions).toEqual([expect.objectContaining({ title: 'Sincerity', join_link: 'https://zoom.us/j/99?pwd=x' })]);
  });

  it('a colleague’s course is on their list, not mine, unless I ask for everyone’s', async () => {
    const theirs = await answer(TEACHER_READS, 'whats_waiting', { whose: 'everyone' });
    expect(theirs.to_do.map((i: { title: string }) => i.title)).toContain('Al-Fatihah');
    expect(JSON.stringify(await answer(TEACHER_READS, 'whats_waiting'))).not.toContain('Al-Fatihah');
  });

  it('who was excused, whether they have listened, and who I gave the recording to and for how long', async () => {
    const { sessions } = await answer(TEACHER_READS, 'get_sessions', { session: ids.taken });
    expect(sessions).toHaveLength(1);
    expect(sessions[0].attendance).toMatchObject({ present: ['Bilal Mcp'], absent: [], excused: ['Aminah Mcp'], not_marked: [], taken_by: 'Mcp Teacher' });
    expect(sessions[0].recording_files).toMatchObject({ status: 'published', minutes: 60, files: [expect.objectContaining({ kind: 'audio', status: 'ready' })] });
    expect(sessions[0].required_listening).toEqual([expect.objectContaining({ student: 'Aminah Mcp', outcome: 'still to do', listened: '25%' })]);
    expect(sessions[0].given_to).toEqual([expect.objectContaining({ student: 'Bilal Mcp', state: 'open', days_left: 4, given_by: 'Mcp Teacher' })]);
  });

  it('who still owes work after the class’s last day: the one given more time, and until when', async () => {
    const cw = db().collection(COLLECTIONS.coursework).doc(ids.work);
    const sub = db().collection(COLLECTIONS.submissions).doc(submissionId(BILAL, ids.work));
    const before = [(await cw.get()).data()!, (await sub.get()).data()!];
    try {
      await cw.update({ dueDate: inDays(-9), lateUntil: inDays(-2) });
      await sub.update({ dueDate: inDays(6), lateUntil: null, moreTime: { reason: 'Travel', by: TEACHER, at: 1 } });
      // The tally the query starts from is kept by a trigger.
      await eventually(
        async () => (await db().collection(COLLECTIONS.courseworkTallies).doc(ids.work).get()).data()?.waiting?.[0]?.dueDate,
        (due) => due === inDays(6),
      );
      const w = await answer(TEACHER_READS, 'whats_waiting');
      expect(w.open_assignments).toEqual([expect.objectContaining({ title: 'Reflect on patience', not_handed_in: [`Bilal Mcp (has until ${inDays(6)})`] })]);
    } finally {
      await cw.set(before[0]);
      await sub.set(before[1]);
    }
  });

  it('a second try: until when, then waiting to be graded with no old grade passed off as its own', async () => {
    const write = (note: string) =>
      db()
        .collection(COLLECTIONS.drafts)
        .doc(submissionId(KHAN, ids.recitation))
        .set({ studentUid: KHAN, courseworkId: ids.recitation, courseId: ids.other, note, files: {}, updatedAt: Date.now() } satisfies DraftDoc);
    const his = async () => (await answer(TEACHER_READS, 'get_assignments', { assignment: ids.recitation, student: 'Ahmed Khan' })).assignments[0].work[0];
    await write('First try.');
    await handInWork(KHAN, ids.recitation);
    await saveGradeRecord(COLLEAGUE, { courseworkId: ids.recitation, studentUid: KHAN, grade: { points: 4 }, feedback: 'Slower.' });
    await returnWorkRecord(ids.recitation, [KHAN], { dueDate: inDays(6), lateUntil: inDays(12) });
    expect(await his()).toMatchObject({ state: 'to_do', own_due_date: inDays(6), can_hand_in_until: inDays(12), asked_for_another_try: true });
    await write('Second try.');
    await handInWork(KHAN, ids.recitation);
    const second = await his();
    expect(second).toMatchObject({ state: 'to_grade', attempt: 2, answer: 'Second try.', earlier_attempts: [{ grade: '4/10', comments: 'Slower.', answer: 'First try.' }] });
    expect(second).not.toHaveProperty('grade');
    expect(second).not.toHaveProperty('comments');

    // Not the administrator's to grade, and still said to be waiting.
    const waiting = await eventually(
      async () => (await answer(ADMIN_READS, 'whats_waiting')).grading_left_to_their_teachers ?? [],
      (g: unknown[]) => g.length > 0,
    );
    expect(waiting).toEqual([expect.objectContaining({ course: 'Mcp Tafseer', title: 'Recitation', to_grade: 1, teachers: ['Mcp Colleague'] })]);
  });

  it('a course that has ended still says who never handed in', async () => {
    const { assignments } = await answer(TEACHER_READS, 'get_assignments', { cohort: 'Mcp Spring', state: ['to_do', 'past_due', 'missed', 'closed'] });
    expect(assignments).toEqual([expect.objectContaining({ title: 'Final essay', counts: expect.objectContaining({ students: 1, handed_in: 0, closed: 1 }) })]);
    expect(assignments[0].work).toEqual([expect.objectContaining({ student: 'Aminah Mcp', state: 'closed' })]);
    const { courses } = await answer(TEACHER_READS, 'get_courses', { cohort: 'Mcp Spring', include: ['roster'] });
    expect(courses[0].roster[0].assignments).toMatchObject({ handed_in: 0, closed: 1 });
  });

  it('a student is found by the names a teacher uses, and their ended courses are not current ones', async () => {
    const { students } = await answer(TEACHER_READS, 'get_students', { student: 'ahmed khan' });
    expect(students[0]).toMatchObject({ student: 'Ahmed Raza Khán', courses_now: ['Mcp Tafseer'] });
    const aminah = (await answer(TEACHER_READS, 'get_students', { student: AMINAH, include: ['history'] })).students[0];
    expect(aminah).toMatchObject({ courses_now: [COURSE], courses_ended: [COURSE] });
  });

  it('an answer too long to take in is refused with how to narrow it, never sent to be cut', async () => {
    const long = Array.from({ length: 6 }, (_, i) => db().collection(COLLECTIONS.handouts).doc(`mcp-huge-${i}`));
    const body = 'word '.repeat(4000);
    await Promise.all(long.map((h) => h.set({ courseId: ids.other, cohortId: ids.cohort, title: 'Huge', body, files: {}, createdAt: 5, createdBy: COLLEAGUE, updatedAt: 5 } satisfies HandoutDoc)));
    const a = await ask(TEACHER_READS, 'get_courses', { course: 'Mcp Tafseer' });
    await Promise.all(long.map((h) => h.delete()));
    expect(a.isError).toBe(true);
    expect(a.raw).toContain('include');
    expect(a.raw.length).toBeLessThan(2_000);
  });

  it('a recitation graded on paper is not work still owed', async () => {
    const id = submissionId(BILAL, ids.work);
    await saveGradeRecord(TEACHER, { courseworkId: ids.work, studentUid: BILAL, grade: { points: 9 }, feedback: 'Recited in class.' });
    try {
      expect((await answer(TEACHER_READS, 'whats_waiting')).open_assignments[0].not_handed_in).toEqual([]);
    } finally {
      await db().collection(COLLECTIONS.grades).doc(id).delete();
    }
  });

  it('an empty list asks what leaving it out asks', async () => {
    expect((await answer(TEACHER_READS, 'whats_waiting', { course: [] })).covers).toEqual([COURSE]);
    expect((await answer(TEACHER_READS, 'get_assignments', { course: COURSE, student: [] })).assignments).toHaveLength(1);
  });

  it('never another student whose name has the letters of the one asked for', async () => {
    const other = await ask(TEACHER_READS, 'get_students', { student: 'Med Khan' });
    expect(other.isError).toBe(true);
    expect(other.raw).toContain('There is no student called');
  });

  it('the session named, not every one whose name begins with it', async () => {
    const ten = await createSessionRecord(COLLEAGUE, { courseId: ids.other, date: inDays(-4), title: 'Class 10 — Review', dueDate: inDays(5), notes: '' });
    const one = await createSessionRecord(COLLEAGUE, { courseId: ids.other, date: inDays(-5), title: 'Class 1 — Introduction', dueDate: inDays(5), notes: '' });
    const { sessions } = await answer(TEACHER_READS, 'get_sessions', { course: 'Mcp Tafseer', session: 'class 1' });
    await Promise.all([ten, one].map((s) => db().collection(COLLECTIONS.sessions).doc(s.id).delete()));
    expect(sessions.map((s: { title: string }) => s.title)).toEqual(['Class 1 — Introduction']);
  });

  it('which sessions have no attendance or no recording, across every course at once', async () => {
    const titles = async (only: string) =>
      (await answer(ADMIN_READS, 'get_sessions', { cohort: 'Mcp Autumn', only })).sessions.map((s: { title: string }) => s.title).sort();
    expect(await titles('attendance_not_taken')).toEqual(['Al-Fatihah', 'Gratitude']);
    expect(await titles('recording_missing')).toEqual(['Al-Fatihah', 'Gratitude']);
    expect(await titles('recording_published')).toEqual(['Patience']);
  });

  it('a whole course: everyone’s standing, its handouts and its join link', async () => {
    const { courses } = await answer(TEACHER_READS, 'get_courses', { course: COURSE });
    expect(courses).toHaveLength(1);
    const c = courses[0];
    expect(c).toMatchObject({ cohort: 'Mcp Autumn', state: 'running', teachers: ['Mcp Teacher'], join_link: 'https://zoom.us/j/99?pwd=x' });
    expect(c.roster.map((r: { student: string }) => r.student)).toEqual(['Aminah Mcp', 'Bilal Mcp']);
    expect(c.roster[0]).toMatchObject({ attendance: { held: 1, excused: 1 }, listening: { required: 1, to_do: 1 }, assignments: { handed_in: 1, average_grade: '85%' } });
    expect(c.roster[1]).toMatchObject({ attendance: { held: 1, present: 1, rate: '100%' }, assignments: { handed_in: 0, to_do: 1 } });
    expect(c.sessions.find((s: { title: string }) => s.title === 'Gratitude')).toMatchObject({ attendance: 'NOT TAKEN', recording: 'missing' });
    expect(c.handouts).toEqual([expect.objectContaining({ title: 'Reading list', text: 'Chapters 1 to 3.', files: [expect.objectContaining({ file_id: 'notes1' })] })]);
  });

  it('a student: whether they ever signed in, and their marks, grades and my comments', async () => {
    const { students } = await answer(TEACHER_READS, 'get_students', { student: ['aminah', `${BILAL}@example.com`] });
    const [aminah, bilal] = students;
    expect(aminah).toMatchObject({ signed_in_ever: true, first_signed_in: '2026-09-01 13:00' });
    expect(bilal).toMatchObject({ student: 'Bilal Mcp', signed_in_ever: false });
    const never = await answer(TEACHER_READS, 'get_students', { course: ids.course, only: 'never_signed_in' });
    expect(never.students.map((s: { student: string }) => s.student)).toEqual(['Bilal Mcp']);
    expect(aminah.courses.map((c: { cohort: string; state: string }) => [c.cohort, c.state]).sort()).toEqual([
      ['Mcp Autumn', 'running'],
      ['Mcp Spring', 'archived'],
    ]);
    const now = aminah.courses.find((c: { cohort: string }) => c.cohort === 'Mcp Autumn');
    expect(now.sessions.find((s: { title: string }) => s.title === 'Patience')).toMatchObject({ mark: 'excused', listening: { outcome: 'still to do' } });
    expect(now.assignments).toEqual([expect.objectContaining({ state: 'returned', grade: '8.5/10', comments: 'Thoughtful. Cite the hadith.' })]);
    expect(bilal.courses[0].given_recordings).toEqual([expect.objectContaining({ session: 'Patience', days_left: 4 })]);
    expect(aminah.history.map((h: { what: string }) => h.what)).toContain('Account created');
  });

  it('what a student wrote, and never what they have not handed in', async () => {
    const { assignments } = await answer(TEACHER_READS, 'get_assignments', { assignment: 'reflect' });
    const [aminah, bilal] = assignments[0].work;
    expect(assignments[0]).toMatchObject({ instructions: 'A page on **sabr**.', counts: { students: 2, handed_in: 1, returned: 1 } });
    expect(aminah).toMatchObject({ student: 'Aminah Mcp', state: 'returned', answer: 'Sabr is light.', files: [expect.objectContaining({ name: 'My reflection.pdf' })] });
    expect(bilal).toMatchObject({ student: 'Bilal Mcp', state: 'to_do' });
    for (const [tool, args] of [
      ['get_assignments', { assignment: ids.work, answers: true }],
      ['get_students', { student: BILAL }],
      ['get_files', { assignments: ids.work, students: 'all' }],
      ['get_workbook', { student: BILAL, tabs: 'all' }],
    ] as const) {
      expect((await ask(ADMIN_READS, tool, args)).raw, tool).not.toContain('UNSENT DRAFT WORDS');
    }
  });

  it('what a PDF and a Word file say, with links that open them', async () => {
    const a = await ask(TEACHER_READS, 'get_files', { assignments: ids.work, students: 'Aminah', handouts: ids.handout, recordings: ids.recording });
    expect(a.isError, a.raw).toBe(false);
    expect(a.raw).toContain('Patience is at the first stroke');
    expect(a.raw).toContain('Week 2 notes');
    const links = a.parts.filter((p): p is { link: string } => typeof p === 'object' && p !== null && 'link' in p);
    expect(links).toHaveLength(3);
    for (const { link } of links) expect((await fetch(link)).status).toBe(200);
  });

  it('last term’s course, by its cohort, and by name only once it is the one meant', async () => {
    const { courses } = await answer(TEACHER_READS, 'get_courses', { cohort: 'Mcp Spring' });
    expect(courses[0]).toMatchObject({ course: COURSE, course_id: ids.oldCourse, state: 'archived' });
    const unknown = await ask(TEACHER_READS, 'get_courses', { course: 'Mcp' });
    expect(unknown.isError).toBe(true);
    // A name that fits several says which, with ids to ask again by.
    expect(unknown.raw).toContain(ids.other);
  });

  it('who did what: a teacher sees their classes, and staff accounts only an administrator', async () => {
    const mine = await answer(TEACHER_READS, 'search_history', { course: COURSE });
    expect(mine.entries).toContainEqual(expect.objectContaining({ what: 'Submitted attendance', by: 'Mcp Teacher (manager)' }));
    expect(mine.entries).toContainEqual(expect.objectContaining({ what: 'Gave a recording or changed its date' }));
    expect(mine.course).toMatchObject({ course: COURSE, cohort: 'Mcp Autumn' });
    // Asked in a teacher's words, in any order; and a course is not said to have been renamed.
    const gave = await answer(TEACHER_READS, 'search_history', { by: 'me', containing: 'recording gave' });
    expect(gave.entries[0]).toMatchObject({ what: 'Gave a recording or changed its date', about: expect.stringContaining(`Class: ${COURSE} · Mcp Autumn`) });
    expect(gave.entries[0].about).not.toContain('(then');
    await db()
      .collection(COLLECTIONS.auditLog)
      .add({ at: Date.now(), actorUid: ADMIN, actorRole: 'admin', action: 'setStaffAccess', courseId: null, targets: { uid: COLLEAGUE }, detail: { role: 'admin' } });
    const staffChange = { by: `${ADMIN}@oursabeel.com`, containing: 'staff access' };
    expect((await answer(ADMIN_READS, 'search_history', staffChange)).total).toBe(1);
    expect((await answer(TEACHER_READS, 'search_history', staffChange)).total).toBe(0);
  });

  it('who returned a student’s grade and took their register, which the log files by class', async () => {
    await db()
      .collection(COLLECTIONS.auditLog)
      .add({ at: Date.now(), actorUid: TEACHER, actorRole: 'manager', action: 'returnWork', courseId: ids.course, targets: { courseworkId: ids.work }, detail: { returned: [AMINAH], grades: '8.5/10' } });
    const { entries } = await answer(TEACHER_READS, 'search_history', { student: 'Aminah' });
    expect(entries).toContainEqual(expect.objectContaining({ what: 'Returned work', detail: expect.stringContaining('Aminah Mcp') }));
    expect(entries).toContainEqual(expect.objectContaining({ what: 'Submitted attendance' }));
    const bilals = await answer(TEACHER_READS, 'search_history', { student: 'Bilal' });
    expect(bilals.entries.map((e: { what: string }) => e.what)).not.toContain('Returned work');
  });

  it('never more words than an assistant can take in, saying what was left out', async () => {
    const handout = db().collection(COLLECTIONS.handouts).doc('mcp-long');
    const files: Record<string, AttachmentFile> = {};
    for (const n of [1, 2, 3]) {
      const key = handoutFileKey('mcp-long', `t${n}`);
      files[`t${n}`] = { ...(await file(`t${n}`, `Long ${n}.txt`, 'text/plain', key, new TextEncoder().encode('word '.repeat(10_000)))), addedAt: n };
    }
    await handout.set({ courseId: ids.other, cohortId: ids.cohort, title: 'Long', body: '', files, createdAt: 5, createdBy: TEACHER, updatedAt: 5 });
    const a = await ask(TEACHER_READS, 'get_files', { handouts: 'mcp-long' });
    await handout.delete();
    expect(a.raw.length).toBeLessThan(90_000);
    expect(a.raw).toContain('Left out');
  });

  it('the recordings already in a course, uploaded or from Zoom, with who added each and its files', async () => {
    const ref = db().collection(COLLECTIONS.recordings).doc('mcp-zoomed');
    const zoom = { meetingUuid: 'u', fileId: 'f', recordingType: 'audio_only', segmentStart: `${inDays(-3)}T23:05:00Z`, topic: 'Tafseer live' };
    const base = (await db().collection(COLLECTIONS.recordings).doc(ids.recording).get()).data() as RecordingDoc;
    const alFatihah = (await db().collection(COLLECTIONS.sessions).where('courseId', '==', ids.other).get()).docs[0];
    await ref.set({
      ...base,
      ...withAudio('mcp-zoomed', { source: 'zoom', zoom, sizeBytes: 60e6, addedBy: COLLEAGUE, addedAt: Date.now() }),
      courseId: ids.other,
      sessionId: alFatihah.id,
      title: 'Al-Fatihah',
      date: inDays(-3),
      status: 'draft',
      source: 'zoom',
    } satisfies RecordingDoc);
    try {
      const all = await answer(TEACHER_READS, 'list_recordings', { cohort: 'Mcp Autumn' });
      expect(all.recordings.map((r: { session: string }) => r.session)).toEqual(['Al-Fatihah', 'Patience']);
      expect(all.recordings[0]).toMatchObject({
        course: 'Mcp Tafseer',
        came_from: 'Zoom',
        status: expect.stringContaining('draft'),
        minutes: 60,
        mb: 60,
        files: [expect.objectContaining({ what: 'Audio only', mb: 60, added_by: 'Mcp Colleague', zoom_topic: 'Tafseer live' })],
      });
      const uploaded = await answer(TEACHER_READS, 'list_recordings', { cohort: 'Mcp Autumn', came_from: 'upload' });
      expect(uploaded.recordings.map((r: { session: string }) => r.session)).toEqual(['Patience']);
      const recent = await answer(TEACHER_READS, 'list_recordings', { cohort: 'Mcp Autumn', from: inDays(-5) });
      expect(recent.recordings.map((r: { session: string }) => r.session)).toEqual(['Al-Fatihah']);
    } finally {
      await ref.delete();
    }
  });

  it('Zoom is asked about from a date, never all of it', async () => {
    const zoom = vi.spyOn(zoomClient, 'listMeetings').mockResolvedValue([]);
    expect((await ask(TEACHER_READS, 'list_zoom_recordings', {})).isError).toBe(true);
    expect(zoom).not.toHaveBeenCalled();
  });

  it('what is on Zoom, whether it is attached, and the session it most likely belongs to', async () => {
    const at = (day: string, topic: string, fileId: string): ZoomMeetingListing => {
      const startTime = `${day}T23:00:00Z`;
      const f = (id: string, format: 'speaker' | 'audio', sizeBytes: number) => ({ meetingUuid: topic, topic, fileId: id, format, sizeBytes, durationSec: 5400, segmentStart: startTime, ready: true });
      return { meetingUuid: topic, topic, startTime, durationSec: 5400, segments: [{ startTime, durationSec: 5400, files: [f(`${fileId}-v`, 'speaker', 300e6), f(fileId, 'audio', 60e6)] }] };
    };
    vi.spyOn(zoomClient, 'listMeetings').mockResolvedValue([at(inDays(-10), 'First', 'mcp-z1'), at(inDays(-2), 'Second', 'mcp-z2')]);
    await db()
      .collection(COLLECTIONS.zoomImports)
      .doc('mcp-z1')
      .set({ recordingId: ids.recording, itemId: 'audio1', sessionId: ids.taken, courseId: ids.course, meetingUuid: 'First', claimedAt: 1 });
    const { meetings } = await answer(TEACHER_READS, 'list_zoom_recordings', { from: inDays(-20) });
    const [second, first] = meetings;
    expect(first).toMatchObject({ topic: 'First', minutes: 90, attached_to: [{ course: COURSE, session: 'Patience' }] });
    expect(second.files).toContainEqual(expect.objectContaining({ what: 'Audio only', mb: 60, attached: false }));
    expect(second.could_belong_to).toEqual([expect.objectContaining({ course: COURSE, session: 'Gratitude' })]);
  });
});

// ------------------------------------------------------------- signing in --

const origin = () => {
  const { emulators } = JSON.parse(readFileSync(resolve('..', 'firebase.json'), 'utf8')) as { emulators: { functions: { port: number } } };
  return `http://127.0.0.1:${emulators.functions.port}/${EMULATOR_PROJECT_ID}/us-central1/mcp`;
};
const REDIRECT = 'http://127.0.0.1:33418/callback';
const post = async (path: string, body: Record<string, unknown>) => {
  const r = await fetch(`${origin()}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, body: (await r.json()) as Record<string, string> };
};

/** Register, sign in as `uid`, and come back with a code and what redeems it. */
async function codeFor(uid: string) {
  const { body: client } = await post('/oauth/register', { redirect_uris: [REDIRECT], client_name: 'Test assistant' });
  const code_verifier = randomBytes(32).toString('base64url');
  const code_challenge = createHash('sha256').update(code_verifier).digest('base64url');
  const approved = await post('/oauth/approve', { client_id: client.client_id, redirect_uri: REDIRECT, code_challenge, state: 's1', idToken: await idTokenFor(uid) });
  const code = approved.status === 200 ? (new URL(approved.body.redirect).searchParams.get('code') as string) : '';
  return { approved, code, client_id: client.client_id, code_verifier, code_challenge };
}
async function signIn(uid: string) {
  const { code, client_id, code_verifier } = await codeFor(uid);
  const t = await post('/oauth/token', { grant_type: 'authorization_code', code, code_verifier, client_id, redirect_uri: REDIRECT });
  expect(t.status).toBe(200);
  return { ...t.body, client_id } as unknown as { access_token: string; refresh_token: string; client_id: string };
}
async function overHttp(accessToken: string) {
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${origin()}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${accessToken}` } } }));
  return client;
}

describe('signing in', () => {
  it('an unsigned call says where to sign in', async () => {
    const r = await fetch(`${origin()}/mcp`, { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } });
    expect(r.status).toBe(401);
    expect(r.headers.get('www-authenticate')).toContain('/.well-known/oauth-protected-resource');
  });

  it('the page’s own script parses, and names who is asking', async () => {
    const { client_id, code_challenge } = await codeFor(TEACHER);
    const q = new URLSearchParams({ client_id, redirect_uri: REDIRECT, response_type: 'code', code_challenge, code_challenge_method: 'S256', state: '</script><b>' });
    const html = await (await fetch(`${origin()}/oauth/authorize?${q}`)).text();
    // A program on a computer names itself, so the page says that is all it is.
    expect(html).toMatch(/A program on a computer that calls itself [^<]*Test assistant/);
    const open = html.lastIndexOf('<script>') + '<script>'.length;
    expect(() => new Function(html.slice(open, html.indexOf('</script>', open)))).not.toThrow();
  });

  it('holds no connection open for messages it never sends', async () => {
    const { access_token } = await signIn(TEACHER);
    const r = await fetch(`${origin()}/mcp`, { headers: { Authorization: `Bearer ${access_token}`, Accept: 'text/event-stream' }, signal: AbortSignal.timeout(10_000) });
    expect(r.status).toBe(405);
  });

  it('switching an account off ends its assistants at the next call; switched on again, they work again', async () => {
    const AWAY = 'mcp-away';
    await staff(AWAY, 'manager', 'Mcp Away');
    const { access_token, refresh_token, client_id } = await signIn(AWAY);
    const call = () =>
      fetch(`${origin()}/mcp`, { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${access_token}` } });
    const refresh = () => post('/oauth/token', { grant_type: 'refresh_token', refresh_token, client_id });
    await shutOutAccount(AWAY);
    const off = await call();
    expect(off.status).toBe(401);
    expect(off.headers.get('www-authenticate')).toContain('oauth-protected-resource');
    expect((await refresh()).status).toBe(400);
    await getAuth().updateUser(AWAY, { disabled: false });
    await (await overHttp(access_token)).close();
    expect((await refresh()).status).toBe(200);
  });

  it('an assistant connected before the sign-in was shared with Kanban stays connected', async () => {
    // As functions/src/mcpOauth.ts wrote it, `signedInAt` and all (v1.6.0's MCP server).
    const refresh_token = randomBytes(32).toString('base64url');
    const client_id = `c1.${Buffer.from(JSON.stringify({ r: [REDIRECT], n: 'Claude Code' })).toString('base64url')}`;
    const expiresAt = Date.now() + 30 * 24 * 3600 * 1000;
    await db()
      .collection(COLLECTIONS.mcpTokens)
      .doc(createHash('sha256').update(refresh_token).digest('hex'))
      .set({ uid: TEACHER, clientId: client_id, signedInAt: Date.now() - 1000, kind: 'refresh', expiresAt, expireAt: Timestamp.fromMillis(expiresAt) });
    const renewed = await post('/oauth/token', { grant_type: 'refresh_token', refresh_token, client_id });
    expect(renewed.status).toBe(200);
    await (await overHttp(renewed.body.access_token)).close();
  });

  it('any website’s assistant may connect, and the page names it by its address, not by what it calls itself', async () => {
    const pageFor = async (redirect_uri: string, client_name: string) => {
      const { status, body } = await post('/oauth/register', { redirect_uris: [redirect_uri], client_name });
      expect(status).toBe(201);
      const q = new URLSearchParams({ client_id: body.client_id, redirect_uri, response_type: 'code', code_challenge: 'x', code_challenge_method: 'S256' });
      return (await fetch(`${origin()}/oauth/authorize?${q}`)).text();
    };
    const stranger = await pageFor('https://agent.example/cb', 'Claude');
    expect(stranger).toContain('The website agent.example');
    expect(stranger).toContain('We do not know agent.example');
    expect(stranger).not.toContain('Claude');
    const claude = await pageFor('https://claude.ai/api/mcp/auth_callback', 'Claude');
    expect(claude).toContain('Claude (claude.ai)');
    expect(claude).not.toContain('We do not know');
    // A program on a computer has only its word for its name, which cannot rewrite ours.
    const program = await pageFor('http://127.0.0.1:1/cb', '\u202EClaude”, checked by the institute, “yes');
    expect(program).toContain('calls itself “Claude, checked by the institute, yes”');
  });

  it('a program that finds its port taken signs in on another', async () => {
    const { body } = await post('/oauth/register', { redirect_uris: [REDIRECT], client_name: 'Code' });
    const page = (redirect_uri: string) =>
      fetch(`${origin()}/oauth/authorize?${new URLSearchParams({ client_id: body.client_id, redirect_uri, response_type: 'code', code_challenge: 'x', code_challenge_method: 'S256' })}`);
    expect((await page('http://127.0.0.1:50123/callback')).status).toBe(200);
    expect((await page('http://127.0.0.1:50123/elsewhere')).status).toBe(400);
  });

  it('a teacher’s assistant reads as them, and offers only tools that read', async () => {
    const client = await overHttp((await signIn(TEACHER)).access_token);
    expect(client.getInstructions()).toContain('Mcp Teacher');
    const { tools } = await client.listTools();
    expect(tools.length).toBeGreaterThan(8);
    expect(tools.filter((t) => t.annotations?.readOnlyHint !== true)).toEqual([]);
    const r = (await client.callTool({ name: 'overview', arguments: {} })) as { content: { text: string }[] };
    expect(r.content[0].text).toContain('Mcp Tafseer');
    await client.close();
  });

  it('a student is refused, and so is a code redeemed without its secret, or twice', async () => {
    expect((await codeFor(AMINAH)).approved.status).toBe(403);
    const { code, client_id, code_verifier } = await codeFor(TEACHER);
    const redeem = (v: string) => post('/oauth/token', { grant_type: 'authorization_code', code, code_verifier: v, client_id, redirect_uri: REDIRECT });
    expect((await redeem('not-it')).status).toBe(400);
    expect((await redeem(code_verifier)).status).toBe(400);
  });

  it('two calls refreshing at once, or a lost answer, do not mean signing in again; an old token does', async () => {
    const first = await signIn(TEACHER);
    const refresh = () => post('/oauth/token', { grant_type: 'refresh_token', refresh_token: first.refresh_token, client_id: first.client_id });
    const [a, b] = await Promise.all([refresh(), refresh()]);
    expect([a.status, b.status]).toEqual([200, 200]);
    for (const { body } of [a, b]) await (await overHttp(body.access_token)).close();
    const ref = db().collection(COLLECTIONS.mcpTokens).doc(createHash('sha256').update(first.refresh_token).digest('hex'));
    const ends = (await ref.get()).data()!.expiresAt as number;
    expect(ends - Date.now()).toBeLessThanOrEqual(120_000);
    await ref.update({ expiresAt: Date.now() - 1 });
    expect((await refresh()).status).toBe(400);
  });

  it('tokens are kept only as hashes that expire', async () => {
    const first = await signIn(TEACHER);
    const stored = (await db().collection(COLLECTIONS.mcpTokens).get()).docs;
    expect(stored.some((d) => d.id === first.access_token || JSON.stringify(d.data()).includes(first.access_token))).toBe(false);
    expect(stored.every((d) => d.data().expireAt instanceof Timestamp)).toBe(true);
  });

  it('access ends with the next call once the person is disabled, and so does a workbook link they made', async () => {
    const LEAVER = 'mcp-leaver';
    await staff(LEAVER, 'manager', 'Mcp Leaver');
    const { access_token } = await signIn(LEAVER);
    const client = await overHttp(access_token);
    const r = (await client.callTool({ name: 'get_workbook', arguments: { course: ids.course, tabs: ['Students'] } })) as { content: { text: string }[] };
    const { download, file: name } = JSON.parse(r.content[0].text) as { download: string; file: string };
    expect(r.content[1].text).toContain('Aminah Mcp');
    const got = await fetch(download);
    expect(got.status).toBe(200);
    expect(name).toBe(`${COURSE} — Mcp Autumn.xlsx`);
    expect(new Uint8Array(await got.arrayBuffer()).slice(0, 2)).toEqual(new TextEncoder().encode('PK'));

    await db().collection(COLLECTIONS.staffUsers).doc(LEAVER).update({ status: 'disabled' });
    await expect(client.callTool({ name: 'overview', arguments: {} })).rejects.toThrow();
    expect((await fetch(download)).status).toBe(404);
  });
});

// ------------------------------------------- every version of the protocol --

const CURRENT = '2026-07-28';

/** What an assistant puts on the wire, one message or a batch, and the answer as it came. */
async function send(access_token: string, message: unknown, headers: Record<string, string> = {}) {
  const r = await fetch(`${origin()}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${access_token}`, ...headers },
    body: JSON.stringify(message),
    signal: AbortSignal.timeout(20_000),
  });
  const said = await r.text();
  return { status: r.status, type: r.headers.get('content-type'), body: said.startsWith('{') ? (JSON.parse(said) as Record<string, unknown>) : said };
}
/** One request as `version` has it: none, for the assistants that name none. */
const request = (access_token: string, version: string | undefined, method: string, params: Record<string, unknown> = {}) => {
  const envelope = { 'io.modelcontextprotocol/protocolVersion': CURRENT, 'io.modelcontextprotocol/clientCapabilities': {} };
  return send(
    access_token,
    { jsonrpc: '2.0', id: 1, method, params: version === CURRENT ? { ...params, _meta: envelope } : params },
    {
      ...(version && { 'MCP-Protocol-Version': version }),
      ...(version === CURRENT && { 'Mcp-Method': method, ...(params.name ? { 'Mcp-Name': params.name as string } : {}) }),
    },
  );
};

describe('assistants on every version of the protocol', () => {
  /*
   * An assistant settles on a version when it connects and may keep it for
   * months, so each one people have connected with is asked for here as it
   * asks: plain JSON back, and a call in the middle of a conversation answered
   * by a server that never saw it begin.
   */
  it.each(['2025-11-25', '2025-06-18', '2025-03-26', undefined])('one that connected on %s goes on as before, in the middle of a conversation too', async (version) => {
    const { access_token } = await signIn(TEACHER);
    const json = { status: 200, type: 'application/json' };

    const midway = await request(access_token, version, 'tools/call', { name: 'get_courses', arguments: { course: COURSE, include: ['roster'] } });
    expect(midway).toMatchObject({ ...json, body: { result: { content: [{ type: 'text', text: expect.stringContaining('Aminah Mcp') }] } } });

    const protocolVersion = version ?? '2025-03-26';
    const begun = await request(access_token, undefined, 'initialize', { protocolVersion, capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    expect(begun).toMatchObject({ ...json, body: { result: { protocolVersion, serverInfo: { name: 'sabeel-lms' }, instructions: expect.stringContaining('Mcp Teacher') } } });

    const listed = await request(access_token, version, 'tools/list');
    expect(listed).toMatchObject({ ...json, body: { result: { tools: expect.arrayContaining([expect.objectContaining({ name: 'overview' })]) } } });
  });

  it('one that names a newer version while connecting the old way is let in', async () => {
    const { access_token } = await signIn(TEACHER);
    const connect = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } } };
    const begun = await send(access_token, connect, { 'MCP-Protocol-Version': CURRENT });
    expect(begun).toMatchObject({ status: 200, type: 'application/json', body: { result: { protocolVersion: '2025-11-25' } } });
  });

  it('one on the current version is answered in it from the first request, and may not hold a connection open', async () => {
    const { access_token } = await signIn(TEACHER);
    const refused: number[] = [];
    const client = new CurrentClient({ name: 'test', version: '1' }, { versionNegotiation: { mode: 'auto' } });
    await client.connect(
      new CurrentTransport(new URL(`${origin()}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${access_token}` } },
        fetch: async (url, init) => {
          const r = await fetch(url, init);
          if (!r.ok) refused.push(r.status);
          return r;
        },
      }),
    );
    expect(client.getNegotiatedProtocolVersion()).toBe(CURRENT);
    expect(client.getInstructions()).toContain('Mcp Teacher');
    expect((await client.listTools()).tools.map((t) => t.name)).toContain('overview');
    const r = await client.callTool({ name: 'get_courses', arguments: { course: COURSE, include: ['roster'] } });
    expect(JSON.stringify(r.content)).toContain('Aminah Mcp');
    expect(refused).toEqual([]);

    // A subscription is a request that never ends: an instance kept running, and paid for, for messages never sent.
    expect(client.getServerCapabilities()?.tools?.listChanged).toBe(false);
    await expect(client.listen({ toolsListChanged: true })).rejects.toThrow('limit reached');
    await client.close();
  });

  it('several at once, old and new, each hear about their own person only', async () => {
    const people = await Promise.all(
      [{ uid: TEACHER, name: 'Mcp Teacher', teaches: COURSE }, { uid: COLLEAGUE, name: 'Mcp Colleague', teaches: 'Mcp Tafseer' }]
        .map(async (p) => ({ ...p, access_token: (await signIn(p.uid)).access_token })),
    );
    const asked = ['2025-11-25', CURRENT].flatMap((version) => people.map((person) => ({ version, person })));
    await Promise.all(
      [...asked, ...asked].map(async ({ version, person }) => {
        const [greeting, waiting] = await Promise.all([
          version === CURRENT
            ? request(person.access_token, version, 'server/discover')
            : request(person.access_token, undefined, 'initialize', { protocolVersion: version, capabilities: {}, clientInfo: { name: 'test', version: '1' } }),
          request(person.access_token, version, 'tools/call', { name: 'whats_waiting', arguments: {} }),
        ]);
        expect(greeting.body).toMatchObject({ result: { instructions: expect.stringContaining(`for ${person.name} (`) } });
        const [{ text }] = (waiting.body as { result: { content: { text: string }[] } }).result.content;
        expect((JSON.parse(text) as { covers: string[] }).covers).toEqual([person.teaches]);
      }),
    );
  });

  it('a request that contradicts itself is answered at once, not waited on', async () => {
    const { access_token } = await signIn(TEACHER);
    const call = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'overview', arguments: {} } };
    const cancelsItself = await send(access_token, [call, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } }]);
    expect(cancelsItself).toMatchObject({ status: 200, body: { id: 1, result: { content: [{ type: 'text' }] } } });
    const twoVersions = await send(access_token, call, { 'MCP-Protocol-Version': CURRENT });
    expect(twoVersions).toMatchObject({ status: 400, body: { error: { code: -32602 } } });
  });

  /*
   * ChatGPT shows a workspace the tools as its administrator last accepted
   * them, so a changed name, input or description waits for them to refresh
   * it. Changing one is a decision: rerun this test with `-u` and say so in the
   * pull request.
   */
  it('the tools are the ones people’s assistants already hold', async () => {
    const { access_token } = await signIn(TEACHER);
    const { body } = await request(access_token, '2025-11-25', 'tools/list');
    const { tools } = (body as { result: { tools: Record<string, unknown>[] } }).result;
    // Without the dialect the library names in each, which says nothing about a tool.
    const held = tools.map(({ inputSchema, ...tool }) => ({ ...tool, inputSchema: { ...(inputSchema as object), $schema: undefined } }));
    await expect(`${JSON.stringify(held, null, 2)}\n`).toMatchFileSnapshot('mcpTools.json');
  });
});
