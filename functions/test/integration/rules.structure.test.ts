import { describe, it, beforeAll, afterAll, beforeEach, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import {
  collection,
  doc,
  getDoc,
  getDocs,
  query,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';
import { COLLECTIONS, EMULATOR_PROJECT_ID, enrollmentId } from '@sabeel/shared';
import { seedStaffRecords } from './staffRecords';

/**
 * Rules for cohorts, courses and enrollments.
 *
 * Every staff member reads every class and every roster; the failure mode
 * left is "a student sees another student's enrolment, or a class they are not
 * in", asserted in both directions. The scale test at the bottom holds the
 * rosters' queries cheap above a row count where a per-row lookup would show.
 */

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
const STU_A = 'stuA';
const STU_B = 'stuB';
const CLASS_MINE = 'classMine';
const CLASS_THEIRS = 'classTheirs';
const COHORT = 'cohort1';

beforeEach(async () => {
  await testEnv.clearFirestore();
  await seedStaffRecords(testEnv, { [ADMIN]: 'admin', [MINE]: 'manager', [THEIRS]: 'manager' });
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, COLLECTIONS.cohorts, COHORT), {
      name: 'Autumn',
      archived: false,
      createdAt: 1,
      createdBy: ADMIN,
    });
    const cls = (id: string, managerUids: string[]) =>
      setDoc(doc(db, COLLECTIONS.courses, id), {
        cohortId: COHORT,
        name: id,
        archived: false,
        effectiveActive: true,
        archivedAccess: false,
        managerUids,
        createdAt: 1,
        createdBy: ADMIN,
      });
    const enrol = (studentUid: string, courseId: string) =>
      setDoc(doc(db, COLLECTIONS.enrollments, enrollmentId(studentUid, courseId)), {
        studentUid,
        courseId,
        cohortId: COHORT,
        active: true,
        stretches: [{ from: 1, to: null }],
        enrolledBy: ADMIN,
      });
    await Promise.all([
      cls(CLASS_MINE, [MINE]),
      cls(CLASS_THEIRS, [THEIRS]),
      enrol(STU_A, CLASS_MINE),
      enrol(STU_B, CLASS_THEIRS),
    ]);
  });
});

const ctx = (uid: string, role: string) =>
  testEnv.authenticatedContext(uid, { role, status: 'active' }).firestore();
const admin = () => ctx(ADMIN, 'admin');
const mine = () => ctx(MINE, 'manager');
const theirs = () => ctx(THEIRS, 'manager');
const studentA = () => ctx(STU_A, 'student');

describe('cohorts', () => {
  it('are readable by any staff, and by nobody else', async () => {
    await assertSucceeds(getDocs(collection(admin(), COLLECTIONS.cohorts)));
    await assertSucceeds(getDocs(collection(mine(), COLLECTIONS.cohorts)));
    await assertFails(getDocs(collection(studentA(), COLLECTIONS.cohorts)));
  });

  it('cannot be written by anyone, including an admin', async () => {
    await assertFails(updateDoc(doc(admin(), COLLECTIONS.cohorts, COHORT), { archived: true }));
  });
});

describe('courses', () => {
  it('let an admin list everything, unconstrained', async () => {
    await assertSucceeds(getDocs(collection(admin(), COLLECTIONS.courses)));
  });

  it('let a manager list every class, unconstrained, and their own by array-contains', async () => {
    await assertSucceeds(getDocs(collection(mine(), COLLECTIONS.courses)));
    await assertSucceeds(
      getDocs(
        query(
          collection(mine(), COLLECTIONS.courses),
          where('managerUids', 'array-contains', MINE),
        ),
      ),
    );
  });

  it('let a manager read a class they do not run', async () => {
    await assertSucceeds(getDoc(doc(mine(), COLLECTIONS.courses, CLASS_MINE)));
    await assertSucceeds(getDoc(doc(mine(), COLLECTIONS.courses, CLASS_THEIRS)));
    await assertSucceeds(getDoc(doc(theirs(), COLLECTIONS.courses, CLASS_MINE)));
  });

  it('let a manager list the classes another teacher runs', async () => {
    await assertSucceeds(
      getDocs(
        query(
          collection(mine(), COLLECTIONS.courses),
          where('managerUids', 'array-contains', THEIRS),
        ),
      ),
    );
  });

  it('let an enrolled student read their class, but not another', async () => {
    await assertSucceeds(getDoc(doc(studentA(), COLLECTIONS.courses, CLASS_MINE)));
    await assertFails(getDoc(doc(studentA(), COLLECTIONS.courses, CLASS_THEIRS)));
  });

  it('stop reading it once the student has been removed from the class', async () => {
    // Unenrolment keeps the enrolment row for the history, so "the row exists"
    // was true of a student removed from the class months ago.
    await testEnv.withSecurityRulesDisabled(async (c) => {
      await updateDoc(doc(c.firestore(), COLLECTIONS.enrollments, enrollmentId(STU_A, CLASS_MINE)), {
        active: false,
        stretches: [{ from: 1, to: 2 }],
      });
    });
    await assertFails(getDoc(doc(studentA(), COLLECTIONS.courses, CLASS_MINE)));
  });

  it('never let a student LIST courses', async () => {
    await assertFails(getDocs(collection(studentA(), COLLECTIONS.courses)));
  });

  /**
   * The get/list split decides how a student screen may subscribe, so it is
   * asserted on the exact shape the app would otherwise reach for.
   *
   * `where('__name__','==',id)` looks like a document read and is not: it is a
   * LIST, evaluated against the `list` rule, which the student arm never grants
   * — even for the single class they are enrolled in. A document listener is a
   * `get` and is allowed.
   *
   * This is why useCourse and useRecording are document listeners: both are
   * reached by students through the player, and the query form fails closed on
   * exactly that population — an empty screen and a console warning, not an
   * error anybody would notice. It shipped that way for one e2e run.
   */
  it('deny a student the single-id LIST that mimics a document read', async () => {
    await assertFails(
      getDocs(
        query(collection(studentA(), COLLECTIONS.courses), where('__name__', '==', CLASS_MINE)),
      ),
    );
    // …while the document listener's underlying read of the SAME class is fine.
    await assertSucceeds(getDoc(doc(studentA(), COLLECTIONS.courses, CLASS_MINE)));
  });

  it('are write-denied to everyone', async () => {
    await assertFails(updateDoc(doc(admin(), COLLECTIONS.courses, CLASS_MINE), { name: 'x' }));
    await assertFails(
      updateDoc(doc(mine(), COLLECTIONS.courses, CLASS_MINE), { managerUids: [MINE, THEIRS] }),
    );
  });
});

describe('enrollments', () => {
  it('let a student list their OWN, and nothing else', async () => {
    await assertSucceeds(
      getDocs(
        query(
          collection(studentA(), COLLECTIONS.enrollments),
          where('studentUid', '==', STU_A),
        ),
      ),
    );
    // Unconstrained, or constrained to somebody else: both denied.
    await assertFails(getDocs(collection(studentA(), COLLECTIONS.enrollments)));
    await assertFails(
      getDocs(
        query(
          collection(studentA(), COLLECTIONS.enrollments),
          where('studentUid', '==', STU_B),
        ),
      ),
    );
  });

  it('do not let a student read another student\'s enrolment directly', async () => {
    await assertSucceeds(
      getDoc(doc(studentA(), COLLECTIONS.enrollments, enrollmentId(STU_A, CLASS_MINE))),
    );
    await assertFails(
      getDoc(doc(studentA(), COLLECTIONS.enrollments, enrollmentId(STU_B, CLASS_THEIRS))),
    );
  });

  it('let a scoped manager read their class roster', async () => {
    await assertSucceeds(
      getDocs(
        query(collection(mine(), COLLECTIONS.enrollments), where('courseId', '==', CLASS_MINE)),
      ),
    );
  });

  it('let a manager read the roster of a class they do not run', async () => {
    await assertSucceeds(
      getDocs(
        query(collection(mine(), COLLECTIONS.enrollments), where('courseId', '==', CLASS_THEIRS)),
      ),
    );
    await assertSucceeds(
      getDoc(doc(mine(), COLLECTIONS.enrollments, enrollmentId(STU_B, CLASS_THEIRS))),
    );
  });

  /**
   * "Which classes is this student in?" is one query for every staff member,
   * across every class, whoever runs them.
   */
  it('let a manager ask which classes a student is in, as an admin may', async () => {
    await assertSucceeds(
      getDocs(
        query(collection(mine(), COLLECTIONS.enrollments), where('studentUid', '==', STU_A)),
      ),
    );
    await assertSucceeds(
      getDocs(
        query(collection(admin(), COLLECTIONS.enrollments), where('studentUid', '==', STU_A)),
      ),
    );
  });

  it('let a manager read one enrollment by id in a course they run', async () => {
    await assertSucceeds(
      getDoc(doc(mine(), COLLECTIONS.enrollments, enrollmentId(STU_A, CLASS_MINE))),
    );
  });

  /**
   * THE ABSENT DOCUMENT IS THE COMMON CASE: a manager asking "is this student
   * in this class?" is asking about an absent document most of the time, and
   * is told there is none, by id or by list.
   */
  it('answer a manager asking about an ABSENT enrollment, by id and by list', async () => {
    await assertSucceeds(
      getDoc(doc(mine(), COLLECTIONS.enrollments, enrollmentId(STU_B, CLASS_MINE))),
    );
    await assertSucceeds(
      getDocs(
        query(
          collection(mine(), COLLECTIONS.enrollments),
          where('courseId', '==', CLASS_MINE),
          where('studentUid', '==', STU_B),
        ),
      ),
    );
  });

  it('are write-denied to everyone', async () => {
    await assertFails(
      updateDoc(doc(admin(), COLLECTIONS.enrollments, enrollmentId(STU_A, CLASS_MINE)), {
        active: false,
      }),
    );
  });
});

describe('query cost: no per-row class lookup', () => {
  /**
   * Firestore caps document-access calls per query, so an arm that looked a
   * class up from each row's data would refuse a query whose rows span many
   * classes. Neither arm of the enrollments rule does: the staff arm is
   * `isStaff()`, and a student's arm reads only the row itself. These hold
   * that, for a roster and for a student's own enrolments across many classes.
   *
   * Both are sized past the limit deliberately: at three rows they pass either
   * way, which is exactly how this ships broken.
   */
  const BIG = 25;

  beforeEach(async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      const writes: Promise<unknown>[] = [];
      for (let i = 0; i < BIG; i++) {
        const uid = `bulk${i}`;
        writes.push(
          setDoc(doc(db, COLLECTIONS.enrollments, enrollmentId(uid, CLASS_MINE)), {
            studentUid: uid,
            courseId: CLASS_MINE,
            cohortId: COHORT,
            active: true,
            stretches: [{ from: 1, to: null }],
            enrolledBy: ADMIN,
          }),
        );
        // …and put student A into many courses, each a DIFFERENT class id.
        const otherCourse = `extra${i}`;
        writes.push(
          setDoc(doc(db, COLLECTIONS.courses, otherCourse), {
            cohortId: COHORT,
            name: otherCourse,
            archived: false,
            effectiveActive: true,
            archivedAccess: false,
            managerUids: [THEIRS],
            createdAt: 1,
            createdBy: ADMIN,
          }),
        );
        writes.push(
          setDoc(doc(db, COLLECTIONS.enrollments, enrollmentId(STU_A, otherCourse)), {
            studentUid: STU_A,
            courseId: otherCourse,
            cohortId: COHORT,
            active: true,
            stretches: [{ from: 1, to: null }],
            enrolledBy: ADMIN,
          }),
        );
      }
      await Promise.all(writes);
    });
  });

  it(`a manager reads a ${BIG}-student roster in one query`, async () => {
    const snap = await assertSucceeds(
      getDocs(
        query(collection(mine(), COLLECTIONS.enrollments), where('courseId', '==', CLASS_MINE)),
      ),
    );
    expect(snap.size).toBeGreaterThanOrEqual(BIG);
  });

  it(`a student reads their own ${BIG}+ enrollments spanning many courses`, async () => {
    // Every row here has a different courseId. This only works because the
    // student arm is satisfied with zero document reads.
    const snap = await assertSucceeds(
      getDocs(
        query(collection(studentA(), COLLECTIONS.enrollments), where('studentUid', '==', STU_A)),
      ),
    );
    expect(snap.size).toBeGreaterThan(BIG);
  });
});
