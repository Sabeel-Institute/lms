import { describe, it, beforeAll, afterAll, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import { collection, doc, getDoc, getDocs, query, setDoc, where } from 'firebase/firestore';
import { COLLECTIONS, EMULATOR_PROJECT_ID } from '@sabeel/shared';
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

const MINE = 'mgrMine';
const THEIRS = 'mgrTheirs';
const STUDENT = 'stu1';
const OUTSIDER = 'stu2';
const CLASS_MINE = 'classMine';
const CLASS_THEIRS = 'classTheirs';
const REC = 'rec1';

// Every ledger-read collection shares the same shape: a `courseId` and a
// `studentUid`. Seed one of each in "my" class and one in "theirs".
const LEDGER_COLLECTIONS = [
  COLLECTIONS.completions,
  COLLECTIONS.listeningProgress,
  COLLECTIONS.completionEvents,
  COLLECTIONS.completionOverrides,
];

beforeEach(async () => {
  await testEnv.clearFirestore();
  await seedStaffRecords(testEnv, { admin1: 'admin', [MINE]: 'manager', [THEIRS]: 'manager' });
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, COLLECTIONS.courses, CLASS_MINE), { cohortId: 'c1', managerUids: [MINE] });
    await setDoc(doc(db, COLLECTIONS.courses, CLASS_THEIRS), { cohortId: 'c1', managerUids: [THEIRS] });
    for (const name of LEDGER_COLLECTIONS) {
      await setDoc(doc(db, name, `${STUDENT}_${REC}`), {
        studentUid: STUDENT,
        recordingId: REC,
        courseId: CLASS_MINE,
        completed: true,
        actor: 'student',
      });
      await setDoc(doc(db, name, `${OUTSIDER}_${REC}`), {
        studentUid: OUTSIDER,
        recordingId: REC,
        courseId: CLASS_THEIRS,
        completed: true,
        actor: 'student',
      });
    }
  });
});

const ctx = (uid: string, role: string) =>
  testEnv.authenticatedContext(uid, { role, status: 'active' });
const mgrMine = () => ctx(MINE, 'manager');
const mgrTheirs = () => ctx(THEIRS, 'manager');
const admin = () => ctx('admin1', 'admin');
const student = () => ctx(STUDENT, 'student');

describe('Phase 5 staff ledger reads', () => {
  for (const name of LEDGER_COLLECTIONS) {
    describe(name, () => {
      it('a manager lists their own class, scoped', async () => {
        await assertSucceeds(
          getDocs(query(collection(mgrMine().firestore(), name), where('courseId', '==', CLASS_MINE))),
        );
      });

      it('an admin lists everything', async () => {
        await assertSucceeds(getDocs(collection(admin().firestore(), name)));
      });

      /*
       * A `get`, NOT A LIST — and the positive case, which was missing.
       *
       * `listeningProgress` and `completions` declare `get` and `list` as
       * separate statements, and every staff assertion in this file was a
       * `getDocs`. So the staff arm of `allow get` was covered by nothing:
       * deleting `|| (resource != null && isStaff())` from it left this whole
       * suite green while the ledger's per-row reads broke.
       */
      it('a manager reads a single row in their own class', async () => {
        await assertSucceeds(getDoc(doc(mgrMine().firestore(), name, `${STUDENT}_${REC}`)));
      });

      it('an admin reads a single row', async () => {
        await assertSucceeds(getDoc(doc(admin().firestore(), name, `${STUDENT}_${REC}`)));
      });

      /*
       * A GET OF A DOCUMENT THAT IS NOT THERE.
       *
       * `resource` is null then, and dereferencing it is a rules EVALUATION
       * ERROR rather than a denial — so a screen asking for a student's own row
       * on a recording that has none gets a failure, not an answer. Absence is
       * the usual case for three of these four collections.
       *
       * `completionEvents` is the exception: its ids are auto-generated, so
       * there is nothing to bind a null arm to and nothing reads it by id, and
       * an unbound arm would answer about anybody's row.
       */
      const idBound = name !== COLLECTIONS.completionEvents;

      it.runIf(idBound)('answers a student asking for their own row before it exists', async () => {
        await assertSucceeds(getDoc(doc(student().firestore(), name, `${STUDENT}_never`)));
      });

      /*
       * AND ONLY ABOUT THEIR OWN. Absent-is-allowed against present-is-denied is
       * an existence oracle, and these ids are `${uid}_${recordingId}` — so an
       * unbound arm would tell one student whether a named classmate had a row
       * on a named recording.
       */
      it.runIf(idBound)('does not answer for a row under someone else’s id', async () => {
        await assertFails(getDoc(doc(student().firestore(), name, `${OUTSIDER}_never`)));
      });

      /*
       * A ROW THAT IS NOT THERE. The three id-bound collections keep their
       * staff `get` arm to a row that exists; `completionEvents` has no null
       * arm at all, so staff are told the row is absent.
       */
      it.runIf(idBound)('still refuses a manager a row that is not there', async () => {
        await assertFails(getDoc(doc(mgrMine().firestore(), name, `${STUDENT}_never`)));
      });

      it.runIf(!idBound)('tells a manager a row is not there', async () => {
        await assertSucceeds(getDoc(doc(mgrMine().firestore(), name, `${STUDENT}_never`)));
      });

      it('a manager reads a row of a class they do not run', async () => {
        await assertSucceeds(getDoc(doc(mgrTheirs().firestore(), name, `${STUDENT}_${REC}`)));
      });

      it('a manager lists a class they do not run', async () => {
        await assertSucceeds(
          getDocs(query(collection(mgrMine().firestore(), name), where('courseId', '==', CLASS_THEIRS))),
        );
      });

      it('a manager lists every class at once', async () => {
        await assertSucceeds(getDocs(collection(mgrMine().firestore(), name)));
      });

      // ---- The shape the app actually sends -------------------------------
      //
      // The recording ledger reads `recordingId ==` alone. Every staff member
      // reads every class's rows, so that query is served without the class,
      // and so is the same query pinned to one class.
      it('a manager lists one recording by recordingId alone', async () => {
        await assertSucceeds(
          getDocs(query(collection(mgrMine().firestore(), name), where('recordingId', '==', REC))),
        );
      });

      it('a manager CAN list one recording within a class they run', async () => {
        await assertSucceeds(
          getDocs(
            query(
              collection(mgrMine().firestore(), name),
              where('courseId', '==', CLASS_MINE),
              where('recordingId', '==', REC),
            ),
          ),
        );
      });

      it('…and an unmatched recording inside their own class is still fine', async () => {
        await assertSucceeds(
          getDocs(
            query(
              collection(mgrMine().firestore(), name),
              where('courseId', '==', CLASS_MINE),
              where('recordingId', '==', 'noSuchRecording'),
            ),
          ),
        );
      });
    });
  }
});

describe('completionOverrides', () => {
  it('a student reads their OWN override (their accountability details)', async () => {
    await assertSucceeds(
      getDoc(doc(student().firestore(), COLLECTIONS.completionOverrides, `${STUDENT}_${REC}`)),
    );
  });

  it("a student cannot read another student's override", async () => {
    await assertFails(
      getDoc(doc(student().firestore(), COLLECTIONS.completionOverrides, `${OUTSIDER}_${REC}`)),
    );
  });

  it('a student lists their own overrides — the shape the home sends — and nobody else\'s', async () => {
    // `useMyOverrides` asks by studentUid; the only student case above is a
    // `get`, so the list arm was asserted nowhere.
    await assertSucceeds(
      getDocs(
        query(collection(student().firestore(), COLLECTIONS.completionOverrides), where('studentUid', '==', STUDENT)),
      ),
    );
    await assertFails(
      getDocs(
        query(collection(student().firestore(), COLLECTIONS.completionOverrides), where('studentUid', '==', OUTSIDER)),
      ),
    );
    await assertFails(getDocs(collection(student().firestore(), COLLECTIONS.completionOverrides)));
  });

  it('no client may write an override (server-only)', async () => {
    for (const c of [mgrMine(), admin(), student()]) {
      await assertFails(
        setDoc(doc(c.firestore(), COLLECTIONS.completionOverrides, `${STUDENT}_${REC}`), {
          studentUid: STUDENT,
          recordingId: REC,
          courseId: CLASS_MINE,
          completed: true,
          reason: 'forged',
          overriddenBy: 'x',
          at: 1,
        }),
      );
    }
  });
});
