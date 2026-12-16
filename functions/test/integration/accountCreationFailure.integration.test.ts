import { describe, it, beforeAll, beforeEach, expect, vi } from 'vitest';
import { initializeApp, getApps } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import type { CallableRequest } from 'firebase-functions/v2/https';
import { COLLECTIONS, EMULATOR_PROJECT_ID, submissionId } from '@sabeel/shared';

vi.mock('../../src/coursework', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/coursework')>();
  return { ...actual, reconcileStudentCoursework: vi.fn(actual.reconcileStudentCoursework) };
});

import { reconcileStudentCoursework, createCourseworkRecord, postCourseworkRecord } from '../../src/coursework';
import { createCohortRecord } from '../../src/cohorts';
import { createCourseRecord } from '../../src/courses';
import { createStudent } from '../../src/students';
import { sweepCleanupTasks } from '../../src/recordings';
import { idTokenFor } from './emulatorToken';

/*
 * A POST-COMMIT FAILURE MUST NOT MAKE A CREATED ACCOUNT LOOK UNCREATED.
 * The Auth user, claims, student record and enrolments are committed before
 * the class's coursework is reconciled. If that reconcile throws, the callable
 * used to throw too: no set-password email, no audit row, and retrying said
 * the email already had an account. It now returns the account, and queues the
 * reconcile for the daily cleanup sweep.
 */
beforeAll(() => {
  if (getApps().length === 0) initializeApp({ projectId: EMULATOR_PROJECT_ID });
});
const db = () => getFirestore();
const ADMIN = 'admin-creation-failure';

beforeEach(async () => {
  vi.mocked(reconcileStudentCoursework).mockClear();
  for (const c of [
    COLLECTIONS.cohorts,
    COLLECTIONS.courses,
    COLLECTIONS.students,
    COLLECTIONS.enrollments,
    COLLECTIONS.coursework,
    COLLECTIONS.submissions,
    COLLECTIONS.cleanupTasks,
    COLLECTIONS.auditLog,
  ]) {
    await db().recursiveDelete(db().collection(c));
  }
  const auth = getAuth();
  const users = await auth.listUsers();
  await auth.deleteUsers(users.users.map((u) => u.uid));
  await db().collection(COLLECTIONS.staffUsers).doc(ADMIN).set({
    displayName: 'Admin',
    email: `${ADMIN}@oursabeel.com`,
    photoUrl: null,
    role: 'admin',
    status: 'active',
    createdAt: 1,
  });
});

describe('creating a student when coursework reconcile fails', () => {
  it('returns the account, emails and audits it, and the sweep finishes the work', async () => {
    const { id: cohortId } = await createCohortRecord(ADMIN, 'Autumn');
    const { id: courseId } = await createCourseRecord(ADMIN, { cohortId, name: 'Hikam' });
    const { id: cwId } = await createCourseworkRecord(ADMIN, courseId, {
      title: 'Reflection',
      instructions: '',
      dueDate: '2099-01-01',
      lateUntil: null,
      grading: { kind: 'scale' },
    });
    await postCourseworkRecord(ADMIN, cwId);
    const actual = vi.mocked(reconcileStudentCoursework).getMockImplementation();
    vi.mocked(reconcileStudentCoursework).mockRejectedValueOnce(new Error('Firestore unavailable'));
    const email = `failure-${Date.now()}@example.com`;
    const req = {
      auth: { uid: ADMIN, token: { role: 'admin', status: 'active' }, rawToken: await idTokenFor(ADMIN) },
      data: { displayName: 'Fatima', email, courseIds: [courseId] },
    } as unknown as CallableRequest;
    const res = (await createStudent.run(req)) as { uid: string; emailSent: boolean };
    expect(res.uid).toBeTruthy();
    const student = await db().collection(COLLECTIONS.students).doc(res.uid).get();
    expect(student.data()).toMatchObject({ displayName: 'Fatima', email });
    const tasks = await db().collection(COLLECTIONS.cleanupTasks).get();
    expect(tasks.docs.map((d) => d.data())).toContainEqual({
      reconcileCoursework: { courseId, studentUid: res.uid },
    });
    expect((await db().collection(COLLECTIONS.auditLog).where('action', '==', 'createStudent').get()).size).toBe(1);
    const sub = db().collection(COLLECTIONS.submissions).doc(submissionId(res.uid, cwId));
    expect((await sub.get()).exists).toBe(false);

    if (actual) vi.mocked(reconcileStudentCoursework).mockImplementation(actual);
    await sweepCleanupTasks();
    expect((await sub.get()).exists).toBe(true);
    expect((await db().collection(COLLECTIONS.cleanupTasks).get()).size).toBe(0);
    await getAuth().deleteUser(res.uid);
  });
});
