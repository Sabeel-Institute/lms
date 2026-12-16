/**
 * Give every student record the two facts the People screens read:
 *
 *  - `classes`, the classes they are in now, from their active enrolments;
 *  - `firstSignedInAt`, from `rulesAcceptedAt`: the institute's rules are the
 *    first screen after the first sign-in. A student who has signed in and not
 *    agreed yet gets their last sign-in, which is as near as Auth's own record
 *    can say. One who never has gets none, and the list says so.
 *
 * From then on the Functions keep both (`currentClasses.ts`, `firstSignIn.ts`).
 * Run it TWICE: BEFORE they are deployed, or a student of long standing who
 * signs in between the two is recorded, for good, as signing in for the first
 * time; and again AFTER, before the web app that reads them, for who joined a
 * class in between. Each write names the version of the record it read: one a callable
 * changed in between is skipped, and a second run finishes it. A record that is
 * already right is not written. Dry run unless --yes:
 *
 *     node scripts/backfill-student-facts.mjs          # says what it would do
 *     node scripts/backfill-student-facts.mjs --yes    # does it
 *
 * Reads and writes with the oursabeel.com account's token; prints none.
 */
import { execFileSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { FIREBASE_PROJECT_ID } from '@sabeel/shared';
import { encodeValue, listDocuments } from './lib/firestore-rest.mjs';
import { classesByStudent } from './lib/student-facts.mjs';

const ACCOUNT = 'faisal.shah@oursabeel.com';
const args = process.argv.slice(2);
const unknown = args.filter((a) => a !== '--yes');
if (unknown.length) {
  console.error(`unknown argument(s): ${unknown.join(' ')}\nusage: node scripts/backfill-student-facts.mjs [--yes]`);
  process.exit(2);
}
const write = args.includes('--yes');
const token = execFileSync('gcloud', ['auth', 'print-access-token', `--account=${ACCOUNT}`], {
  encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'pipe'],
}).trim();
const headers = { Authorization: `Bearer ${token}`, 'X-Goog-User-Project': FIREBASE_PROJECT_ID, 'Content-Type': 'application/json' };

const all = async (collection) => {
  const rows = [];
  for await (const row of listDocuments(FIREBASE_PROJECT_ID, collection, token)) rows.push(row);
  return rows;
};

async function lastSignIns(uids) {
  const out = new Map();
  for (let i = 0; i < uids.length; i += 100) {
    const res = await fetch(`https://identitytoolkit.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/accounts:lookup`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ localId: uids.slice(i, i + 100) }),
    });
    if (!res.ok) throw new Error(`accounts:lookup: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    for (const u of (await res.json()).users ?? []) if (u.lastLoginAt) out.set(u.localId, Number(u.lastLoginAt));
  }
  return out;
}

// THE STUDENTS FIRST. A write is refused when the student has changed since
// they were read, and every change to their classes changes them; so one made
// after this line is refused, and one made before it is in what comes next.
const students = await all('students');
const [enrollments, courses] = await Promise.all([all('enrollments'), all('courses')]);
const classes = classesByStudent(
  enrollments.map((e) => e.data),
  new Map(courses.map((c) => [c.id, c.data.name])),
);
const signedIn = await lastSignIns(students.map((s) => s.id));

const DB = `projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents`;
let written = 0;
let skipped = 0;
let right = 0;
for (const { id, data, updateTime } of students) {
  const change = {};
  const now = classes.get(id) ?? {};
  if (!isDeepStrictEqual(data.classes, now)) change.classes = now;
  const first = data.rulesAcceptedAt ?? signedIn.get(id);
  if (data.firstSignedInAt === undefined && first !== undefined) change.firstSignedInAt = first;
  if (Object.keys(change).length === 0) {
    right++;
    continue;
  }
  console.log(
    `${write ? 'writing' : 'would write'} ${id}: ${Object.keys(now).length} classes, ` +
      `${data.firstSignedInAt ?? first ? 'has signed in' : 'never signed in'}`,
  );
  if (!write) continue;
  const mask = Object.keys(change).map((f) => `updateMask.fieldPaths=${f}`).join('&');
  const res = await fetch(
    `https://firestore.googleapis.com/v1/${DB}/students/${id}?${mask}&currentDocument.updateTime=${encodeURIComponent(updateTime)}`,
    { method: 'PATCH', headers, body: JSON.stringify({ fields: encodeValue(change).mapValue.fields }) },
  );
  if (!res.ok) {
    const text = await res.text();
    if (/FAILED_PRECONDITION/.test(text)) {
      console.log(`  ${id} changed meanwhile: run this again`);
      skipped++;
      continue;
    }
    throw new Error(`students/${id}: HTTP ${res.status} ${text.slice(0, 200)}`);
  }
  written++;
}
console.log(
  `${students.length} students, ${right} already right; ` +
    (write ? `${written} written, ${skipped} to run again` : 'nothing written (dry run; --yes to write)'),
);
