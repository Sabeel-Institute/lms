import { describe, it, beforeAll, afterAll, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { initializeTestEnvironment, assertFails, assertSucceeds, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { collection, doc, getDoc, getDocs, limit, orderBy, query, setDoc, updateDoc, where } from 'firebase/firestore';
import { ACCOUNT_ACTIONS, COLLECTIONS, EMULATOR_PROJECT_ID, enrollmentId } from '@sabeel/shared';
import { seedStaffRecords, seedStudentRecords } from './staffRecords';

/**
 * Two promises the rules keep.
 *
 * A HANDOUT: "every student in the class reads it while the class runs, and
 * no other student does". Leaving the class or archiving it closes it to a
 * student, whatever the class says about its archived recordings. Every staff
 * member reads every class's handouts.
 *
 * A STUDENT'S ACCOUNT HISTORY: "any colleague sees what happened to a
 * student's account, whoever's class it was, and what happened inside any
 * class; no student reads it".
 */
let env: RulesTestEnvironment;
beforeAll(async () => {
  const [host, port] = (process.env.FIRESTORE_EMULATOR_HOST ?? '').split(':');
  env = await initializeTestEnvironment({
    projectId: EMULATOR_PROJECT_ID,
    firestore: { host, port: Number(port), rules: readFileSync(new URL('../../../firestore.rules', import.meta.url), 'utf8') },
  });
});
afterAll(async () => env?.cleanup());

const MINE = 'mgrMine';
const THEIRS = 'mgrTheirs';
const IN = 'stuIn';
const LEFT = 'stuLeft';
const RUNNING = 'running';
const ARCHIVED = 'archived';

const staff = (uid: string) => env.authenticatedContext(uid, { role: 'manager', status: 'active' }).firestore();
const student = (uid: string) => env.authenticatedContext(uid, { role: 'student', status: 'active' }).firestore();

beforeEach(async () => {
  await env.clearFirestore();
  await seedStaffRecords(env, { [MINE]: 'manager', [THEIRS]: 'manager' });
  await seedStudentRecords(env, [IN, LEFT]);
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    for (const [id, running] of [[RUNNING, true], [ARCHIVED, false]] as const) {
      await setDoc(doc(db, COLLECTIONS.courses, id), {
        cohortId: 'c', name: id, archived: !running, effectiveActive: running, archivedAccess: true,
        recordingsClosed: [], managerUids: [MINE], createdAt: 1, createdBy: 'a',
      });
      await setDoc(doc(db, COLLECTIONS.handouts, id), {
        courseId: id, cohortId: 'c', title: 'Notes', body: 'Read', files: {}, createdAt: 1, createdBy: MINE, updatedAt: 1,
      });
      for (const uid of [IN, LEFT]) {
        await setDoc(doc(db, COLLECTIONS.enrollments, enrollmentId(uid, id)), { studentUid: uid, courseId: id, cohortId: 'c', active: uid === IN });
      }
    }
    const row = (id: string, action: string) =>
      setDoc(doc(db, COLLECTIONS.auditLog, id), { at: 1, actorUid: 'a', actorRole: 'admin', action, courseId: RUNNING, targets: { studentUid: IN } });
    await row('enrolled', 'createEnrollment');
    await row('override', 'overrideCompletion');
    await setDoc(doc(db, COLLECTIONS.auditLog, 'deletedStudent'), {
      at: 1, actorUid: 'a', actorRole: 'admin', action: 'deleteAccount', courseId: null, targets: { studentUid: IN }, detail: { account: 'student' },
    });
    await setDoc(doc(db, COLLECTIONS.auditLog, 'deletedStaff'), {
      at: 1, actorUid: 'a', actorRole: 'admin', action: 'deleteAccount', courseId: null, targets: { uid: 'staffGone' }, detail: { account: 'staff' },
    });
  });
});

const listOf = (db: ReturnType<typeof student>, courseId: string) => getDocs(query(collection(db, COLLECTIONS.handouts), where('courseId', '==', courseId)));

describe('a handout', () => {
  it('is read by a student of the class, alone and in its list', async () => {
    await assertSucceeds(getDoc(doc(student(IN), COLLECTIONS.handouts, RUNNING)));
    await assertSucceeds(listOf(student(IN), RUNNING));
  });

  it('closes to a student who left, and to everyone once the class is archived', async () => {
    await assertFails(getDoc(doc(student(LEFT), COLLECTIONS.handouts, RUNNING)));
    await assertFails(listOf(student(LEFT), RUNNING));
    await assertFails(getDoc(doc(student(IN), COLLECTIONS.handouts, ARCHIVED)));
    await assertFails(listOf(student(IN), ARCHIVED));
  });

  it('is read by every teacher, of the class or not, archived or not', async () => {
    await assertSucceeds(listOf(staff(MINE), ARCHIVED));
    await assertSucceeds(listOf(staff(THEIRS), RUNNING));
    await assertSucceeds(listOf(staff(THEIRS), ARCHIVED));
  });

  it('is written by nobody but the server', async () => {
    await assertFails(updateDoc(doc(staff(MINE), COLLECTIONS.handouts, RUNNING), { title: 'x' }));
  });
});

describe('a student’s account history', () => {
  const history = (uid: string) =>
    getDocs(
      query(
        collection(staff(uid), COLLECTIONS.auditLog),
        where('targets.studentUid', '==', IN),
        where('action', 'in', [...ACCOUNT_ACTIONS]),
        orderBy('at', 'desc'),
        limit(100),
      ),
    );

  it('is read by a colleague who runs none of their classes', async () => {
    await assertSucceeds(history(THEIRS));
    await assertSucceeds(getDoc(doc(staff(THEIRS), COLLECTIONS.auditLog, 'enrolled')));
  });

  it('shows them what happened inside a class they do not run, too', async () => {
    await assertSucceeds(getDoc(doc(staff(THEIRS), COLLECTIONS.auditLog, 'override')));
    await assertSucceeds(
      getDocs(query(collection(staff(THEIRS), COLLECTIONS.auditLog), where('courseId', '==', RUNNING), where('targets.studentUid', '==', IN))),
    );
    await assertSucceeds(getDoc(doc(staff(MINE), COLLECTIONS.auditLog, 'override')));
  });

  it('is not a student’s to read, account history or class history', async () => {
    await assertFails(getDoc(doc(student(IN), COLLECTIONS.auditLog, 'enrolled')));
    await assertFails(getDoc(doc(student(IN), COLLECTIONS.auditLog, 'override')));
    await assertFails(getDocs(query(collection(student(IN), COLLECTIONS.auditLog), where('targets.studentUid', '==', IN))));
  });

  it('does not open a colleague’s deletion to every manager', async () => {
    await assertSucceeds(getDoc(doc(staff(THEIRS), COLLECTIONS.auditLog, 'deletedStudent')));
    await assertFails(getDoc(doc(staff(THEIRS), COLLECTIONS.auditLog, 'deletedStaff')));
  });
});
