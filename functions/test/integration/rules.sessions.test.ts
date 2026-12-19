import { describe, expect, it, beforeAll, afterAll, beforeEach } from 'vitest';
import { NO_MEDIA } from '../mediaFixtures';
import { readFileSync } from 'node:fs';
import {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import { collection, doc, getDoc, getDocs, query, setDoc, where } from 'firebase/firestore';
import { COLLECTIONS, EMULATOR_PROJECT_ID, QUEUE_SCOPE, enrollmentId } from '@sabeel/shared';
import { seedStaffRecords } from './staffRecords';

let testEnv: RulesTestEnvironment;

/**
 * `host:port` from the emulator env var the CLI exports.
 *
 * NO fallback port, deliberately. `emulators:exec` always sets these
 * (`firebase-tools/lib/emulator/env.js`), so an unset var means the suite is
 * running outside the wrapper — and a hardcoded default does not rescue that,
 * it points at whatever happens to be on that port. On a machine where three
 * checkouts run emulators, that is a SIBLING's: it reads and writes happily and
 * turns a rules suite green against the wrong database. Failing loudly is the
 * only safe behaviour.
 */
function hostPort(envName: string) {
  const value = process.env[envName];
  if (!value) throw new Error(`${envName} is unset — run via npm run test:emulator`);
  const [host, port] = value.split(':');
  // Literal 127.0.0.1, never 'localhost': the emulators bind IPv4 only, while
  // 'localhost' can resolve to IPv6 ::1 first and fail at connect.
  return { host: host || '127.0.0.1', port: Number(port) };
}

beforeAll(async () => {
  testEnv = await initializeTestEnvironment({
    projectId: EMULATOR_PROJECT_ID,
    firestore: {
      ...hostPort('FIRESTORE_EMULATOR_HOST'),
      rules: readFileSync(new URL('../../../firestore.rules', import.meta.url), 'utf8'),
    },
  });
});

afterAll(async () => {
  await testEnv?.cleanup();
});

const ADMIN = 'admin1';
const MINE = 'mgrMine';
const THEIRS = 'mgrTheirs';
const STUDENT = 'stu1';
const COURSE_MINE = 'courseMine';
const COURSE_THEIRS = 'courseTheirs';
const SESS_MINE = 'sessMine';
const SESS_THEIRS = 'sessTheirs';

beforeEach(async () => {
  await testEnv.clearFirestore();
  await seedStaffRecords(testEnv, { [ADMIN]: 'admin', [MINE]: 'manager' });
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    const course = (id: string, managerUids: string[]) =>
      setDoc(doc(db, COLLECTIONS.courses, id), {
        cohortId: 'c1',
        name: id,
        archived: false,
        effectiveActive: true,
        archivedAccess: false,
        managerUids,
        createdAt: 1,
        createdBy: ADMIN,
      });
    const session = (id: string, courseId: string) =>
      setDoc(doc(db, COLLECTIONS.sessions, id), {
        courseId,
        cohortId: 'c1',
        date: '2026-07-06',
        title: id,
        // Required, and never null: a session with no due date would be one
        // whose access never closes, and no writer in the product can make one.
        dueDate: '2099-01-01',
        notes: '',
        recordingId: null,
        // The whole roster's attendance — the thing students must never see.
        attendance: { [STUDENT]: 'absent' },
        attendanceSubmittedAt: 1,
        notRecorded: false,
        createdAt: 1,
        createdBy: ADMIN,
        updatedAt: 1,
      });
    await Promise.all([
      course(COURSE_MINE, [MINE]),
      course(COURSE_THEIRS, [THEIRS]),
      session(SESS_MINE, COURSE_MINE),
      session(SESS_THEIRS, COURSE_THEIRS),
      // A student enrolled in the course — still must NOT read the session.
      setDoc(doc(db, COLLECTIONS.enrollments, enrollmentId(STUDENT, COURSE_MINE)), {
        studentUid: STUDENT,
        courseId: COURSE_MINE,
        cohortId: 'c1',
        active: true,
        stretches: [{ from: 1, to: null }],
        enrolledBy: ADMIN,
      }),
    ]);
  });
});

const ctx = (uid: string, role: string) =>
  testEnv.authenticatedContext(uid, { role, status: 'active' });
const admin = () => ctx(ADMIN, 'admin');
const mine = () => ctx(MINE, 'manager');
const student = () => ctx(STUDENT, 'student');

describe('sessions rules', () => {
  it('lets an admin read any session', async () => {
    await assertSucceeds(getDocs(collection(admin().firestore(), COLLECTIONS.sessions)));
  });

  it('lets a scoped manager query their own course sessions', async () => {
    await assertSucceeds(
      getDocs(
        query(
          collection(mine().firestore(), COLLECTIONS.sessions),
          where('courseId', '==', COURSE_MINE),
        ),
      ),
    );
  });

  it('lets a manager read a session of a class they do not run', async () => {
    await assertSucceeds(getDoc(doc(mine().firestore(), COLLECTIONS.sessions, SESS_THEIRS)));
    await assertSucceeds(
      getDocs(
        query(
          collection(mine().firestore(), COLLECTIONS.sessions),
          where('courseId', '==', COURSE_THEIRS),
        ),
      ),
    );
  });

  it('lets a manager GET one of their own sessions — what the session page reads', async () => {
    // Every manager positive above is a list; `useSessionState` on the session
    // page, the ledger and the Zoom import is a `get`, and splitting the rule's
    // `get, list` would have left this suite green with that page refused.
    await assertSucceeds(getDoc(doc(mine().firestore(), COLLECTIONS.sessions, SESS_MINE)));
  });

  /**
   * THE QUERY THE STAFF WORK QUEUE SENDS, at the scope it sends it at for a
   * manager.
   *
   * `Today` reads every course the reader can see in one `where('courseId','in',
   * [...])`. Every staff arm of the sessions and recordings rules is
   * `isStaff()`, which reads only the reader's own staff record, so the query
   * costs the same whatever the classes are and whoever runs them.
   */
  it('serves the work queue query for a manager at the full scope it uses', async () => {
    const ids: string[] = [];
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      for (let i = 0; i < QUEUE_SCOPE.manager; i += 1) {
        const courseId = `qc${i}`;
        ids.push(courseId);
        await setDoc(doc(db, COLLECTIONS.courses, courseId), {
          cohortId: 'c1',
          name: courseId,
          archived: false,
          effectiveActive: true,
          archivedAccess: false,
          managerUids: [MINE],
          createdAt: 1,
          createdBy: ADMIN,
        });
        // TWO sessions and a recording per course, as a real term has many
        // sessions in each.
        for (const n of [0, 1]) {
          await setDoc(doc(db, COLLECTIONS.sessions, `qs${i}-${n}`), {
            courseId,
            cohortId: 'c1',
            date: '2026-07-06',
            title: `qs${i}-${n}`,
            dueDate: '2026-07-13',
            notes: '',
            recordingId: null,
            attendance: {},
            attendanceSubmittedAt: null,
            notRecorded: false,
            createdAt: 1,
            createdBy: ADMIN,
            updatedAt: 1,
          });
        }
        await setDoc(doc(db, COLLECTIONS.recordings, `qr${i}`), {
          sessionId: `qs${i}-0`,
          courseId,
          cohortId: 'c1',
          title: `qr${i}`,
          notes: '',
          date: '2026-07-06',
          status: 'published',
          source: 'manual',
          ...NO_MEDIA,
          createdAt: 1,
          createdBy: ADMIN,
          updatedAt: 1,
        });
      }
    });

    /*
     * THE ROW COUNT IS PART OF THE ASSERTION: a query that matched nothing
     * would succeed having judged no row at all.
     */
    const sessions = await assertSucceeds(
      getDocs(
        query(
          collection(mine().firestore(), COLLECTIONS.sessions),
          where('courseId', 'in', ids),
        ),
      ),
    );
    expect(sessions.size).toBe(QUEUE_SCOPE.manager * 2);
    const recordings = await assertSucceeds(
      getDocs(
        query(
          collection(mine().firestore(), COLLECTIONS.recordings),
          where('courseId', 'in', ids),
        ),
      ),
    );
    expect(recordings.size).toBe(QUEUE_SCOPE.manager);
  });

  /**
   * THE SAME QUERY AT THE ADMIN'S WIDTH, for a manager who runs none of the
   * classes: every staff member reads every class, and the rule reads no class
   * to say so, so a manager is served as wide a query as an admin.
   */
  it('serves a manager the same query at the admin’s width, over classes they do not run', async () => {
    const ids: string[] = [];
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      for (let i = 0; i < QUEUE_SCOPE.admin; i += 1) {
        const courseId = `wc${i}`;
        ids.push(courseId);
        await setDoc(doc(db, COLLECTIONS.courses, courseId), {
          cohortId: 'c1',
          name: courseId,
          archived: false,
          effectiveActive: true,
          archivedAccess: false,
          managerUids: [THEIRS],
          createdAt: 1,
          createdBy: ADMIN,
        });
        for (const n of [0, 1]) {
          await setDoc(doc(db, COLLECTIONS.sessions, `ws${i}-${n}`), {
            courseId,
            cohortId: 'c1',
            date: '2026-07-06',
            title: `ws${i}-${n}`,
            dueDate: '2026-07-13',
            notes: '',
            recordingId: null,
            attendance: {},
            attendanceSubmittedAt: null,
            notRecorded: false,
            createdAt: 1,
            createdBy: ADMIN,
            updatedAt: 1,
          });
        }
      }
    });

    const asManager = await assertSucceeds(
      getDocs(
        query(
          collection(mine().firestore(), COLLECTIONS.sessions),
          where('courseId', 'in', ids),
        ),
      ),
    );
    expect(asManager.size).toBe(QUEUE_SCOPE.admin * 2);
  });

  it('does NOT let an enrolled student read a session (attendance is private)', async () => {
    await assertFails(getDoc(doc(student().firestore(), COLLECTIONS.sessions, SESS_MINE)));
    await assertFails(getDocs(collection(student().firestore(), COLLECTIONS.sessions)));
  });

  it('denies every client write (sessions are callable-only)', async () => {
    await assertFails(
      setDoc(doc(mine().firestore(), COLLECTIONS.sessions, 'x'), {
        courseId: COURSE_MINE,
        attendanceSubmittedAt: 1,
      }),
    );
    await assertFails(
      setDoc(doc(admin().firestore(), COLLECTIONS.sessions, SESS_MINE), { title: 'hacked' }),
    );
  });
});
