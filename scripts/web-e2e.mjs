#!/usr/bin/env node
/**
 * End-to-end walkthrough against the web dev server and the emulator suite.
 *
 * Exists because a sign-in screenshot is evidence about nothing else — it is the
 * only screen an unauthenticated script can reach, and it exercises almost none
 * of the app. This drives the real flows and screenshots the authenticated
 * screens, so a phase can be verified without re-deriving the same manual clicks
 * every time.
 *
 * Model: Cohort → Course → Session → Recording. A session owns attendance
 * (present/absent/excused). Being marked EXCUSED is the whole of a student's
 * entitlement: it grants the recording and requires listening to it, once the
 * recording is published AND attendance has been submitted, and it lapses when
 * the session's due date passes. Present and absent grant nothing. There is no
 * "catch-up" concept — a student enrolled after a session's attendance snapshot
 * is simply never in it (enrollment-onward).
 *
 * Run it with `npm run test:e2e`, which starts the emulators, the local media
 * store and the dev server for the run (scripts/e2e-stack.sh), as CI does. To
 * drive a stack you keep up instead (see docs/DEV-TOOLING.md):
 *   npm run emulators          # the emulators and the local media store
 *   cd app && EXPO_PUBLIC_USE_EMULATORS=1 npx expo start --web --port "$(npx sabeel-ci ports web)" --clear
 *   node scripts/web-e2e.mjs
 *
 * SCOPE: this exercises real user FLOWS end to end. It is not a security suite —
 * most screens only query what the user may see, so a widened rule can leave
 * every screen looking correct. Authorization is asserted in
 * functions/test/integration/rules.*.test.ts, which are mutation-tested.
 *
 * Screenshots land in shots/e2e/ (gitignored). LOOK AT THEM — correct values in
 * palette.ts survive right up until you read the rendered screen.
 */
import { fileURLToPath } from 'node:url';
import { config } from '@sabeel-institute/ci-tools/lib/config.mjs';
import { emulatorProject, ports } from '@sabeel-institute/ci-tools/lib/ports.mjs';
import { chromium } from 'playwright';
import { createReadStream, existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname } from 'node:path';
import {
  APP_STORE_URL,
  FIRST_ADMIN_EMAIL,
  HELP_VIDEOS,
  INSTITUTE_TIMEZONE,
  PASSWORD_LINK_ANSWER,
  PLAY_STORE_URL,
  PRIVACY_URL,
  RULES_VERSION,
  SIGN_UP_REFUSED,
  addDays,
  buildXlsx,
  helpVideoKey,
  MCP_URL,
  pushPaths,
  readXlsx,
  todayInZone,
} from '@sabeel/shared';
import {
  AUDIO_FIXTURE,
  AUDIO_SECONDS,
  HEVC_FIXTURE,
  VIDEO_FIXTURE,
  ensureAudioFixture,
  ensureHevcFixture,
  ensureVideoFixture,
  pagePhoto,
  wordFile,
} from './lib/media-fixtures.mjs';
import { putLocalObject } from './lib/media-store.mjs';
import { onReactFault } from './lib/react-faults.mjs';
import { installFailureHook, watchPage } from './lib/failure.mjs';

// The emulator ports and project, from ci-tools.json (`npx sabeel-ci ports`).
const STACK = config(fileURLToPath(new URL('..', import.meta.url)));
const PORTS = ports(STACK);
const EMULATOR_PROJECT_ID = emulatorProject(STACK);

const WEB = process.env.E2E_WEB ?? `http://127.0.0.1:${PORTS.web}/`;
const FN = `http://127.0.0.1:${PORTS.functions}/${EMULATOR_PROJECT_ID}/us-central1`;
const FS = `http://127.0.0.1:${PORTS.firestore}`;
const FS_READ = `${FS}/v1/projects/${EMULATOR_PROJECT_ID}/databases/(default)/documents`;
const FS_WIPE = `${FS}/emulator/v1/projects/${EMULATOR_PROJECT_ID}/databases/(default)/documents`;
const AUTH = `http://127.0.0.1:${PORTS.auth}`;
const SHOTS = 'shots/e2e';
const failures = [];
/**
 * Assert the thing the step above waited for is ON SCREEN.
 *
 * These lines used to read `check(name, true)`. The run did fail when the step
 * failed — the `waitFor` throws — but the line printed as a pass whatever
 * happened, and the summary counted thirteen passes no predicate had produced.
 * A reader scanning the transcript for what this suite proves was reading
 * thirteen sentences backed by nothing.
 */
const shows = (page, testId) =>
  page
    .getByTestId(testId)
    .filter({ visible: true })
    .first()
    .isVisible()
    .catch(() => false);

/** The same, for a screen identified by its words rather than a test id. */
const showsText = (page, text) =>
  page
    .getByText(text, { exact: false })
    .filter({ visible: true })
    .first()
    .isVisible()
    .catch(() => false);

function check(name, ok, detail = '') {
  console.log(`${ok ? '  ok  ' : '  FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures.push(name);
}

/**
 * Start from nothing. Leftover emulator state silently SKIPS the paths that
 * matter — a first run left an admin behind, and every later run then jumped
 * straight past the pending screen while still reporting success.
 */
async function reset() {
  for (const [what, url] of [
    ['firestore', FS_WIPE],
    ['auth', `${AUTH}/emulator/v1/projects/${EMULATOR_PROJECT_ID}/accounts`],
  ]) {
    const r = await fetch(url, { method: 'DELETE' });
    if (!r.ok) throw new Error(`could not clear ${what}: ${r.status}`);
  }
}

/**
 * Out-of-band read; 'Bearer owner' bypasses rules deliberately.
 *
 * EVERY PAGE. The REST list answers thirty documents at a time and says so with
 * a `nextPageToken`, which this ignored — so once a run wrote its thirty-first
 * audit entry the audit assertions read an arbitrary thirty of them, and which
 * actions were "missing" changed from run to run.
 */
async function readCollection(name) {
  const out = [];
  let token = '';
  do {
    const url = `${FS_READ}/${name}?pageSize=300${token ? `&pageToken=${encodeURIComponent(token)}` : ''}`;
    const r = await fetch(url, { headers: { Authorization: 'Bearer owner' } });
    const j = await r.json();
    out.push(...(j.documents ?? []));
    token = j.nextPageToken ?? '';
  } while (token);
  return out;
}

const activeAssignments = async () =>
  (await readCollection('assignments')).filter((a) => a.fields.active?.booleanValue === true);

/**
 * Set one field on one document, out of band.
 *
 * Used to plant a due date already in the past, which no callable will do — the
 * whole point of the validators is that a deadline can only BECOME past by the
 * passage of time. The trigger still fires, so this exercises the real
 * reconcile rather than faking its output.
 */
async function patchField(name, docId, field, value, type = 'stringValue') {
  const url = `${FS_READ}/${name}/${docId}?updateMask.fieldPaths=${field}`;
  const r = await fetch(url, {
    method: 'PATCH',
    headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields: { [field]: { [type]: value } } }),
  });
  if (!r.ok) throw new Error(`patch ${name}/${docId} failed: ${r.status} ${await r.text()}`);
}

/** A whole document, written out of band as a callable would write it (`fields` in REST form). */
async function writeDoc(name, docId, fields) {
  const r = await fetch(`${FS_READ}/${name}/${docId}`, {
    method: 'PATCH',
    headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields }),
  });
  if (!r.ok) throw new Error(`write ${name}/${docId} failed: ${r.status} ${await r.text()}`);
}

installFailureHook('web-e2e');
const browser = await chromium.launch();
const consoleErrors = [];

/**
 * Every live subscription that was ever refused, across every page in the run.
 *
 * `reportListenerError` emits `console.WARN`, so none of this reached
 * `consoleErrors` — three separate denials shipped in v0.3.0 while this suite
 * stayed green, because each one renders as an ordinary empty state and the
 * banner sits above the fold on screens the checks never read. A denial is
 * never correct in a flow the app itself drives, so collect them globally and
 * fail the run on any.
 */
const listenerDenials = [];
const reactFaults = [];

/** `who` tags the errors a page reports, so a 400 can be traced to the session
 *  that met it — the outsider's, whose account is deleted under it, is
 *  expected to see one; anybody else's is news. */
async function newSession(who) {
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
  });
  const page = await ctx.newPage();
  watchPage(page, who);
  page.on('popup', (popup) => watchPage(popup, `${who}-popup`));
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(`[${who}] ${m.text()}`);
    // Denials the app marks expected (a session ending) are excluded by design.
    if (m.type() === 'warning' && / listener\b/.test(m.text()) && !/expected/.test(m.text())) {
      listenerDenials.push(m.text());
    }
  });
  onReactFault(page, (fault) => reactFaults.push(`[${who}] ${fault}`));
  // TAGGED, because the two are not the same news. A `console.error` is the
  // Firebase SDK reporting something it handled; a `pageerror` is an exception
  // or an unhandled rejection that reached the top — a real defect, and one the
  // summary line used to render indistinguishably from the other.
  page.on('pageerror', (e) => consoleErrors.push(`[${who}] UNHANDLED: ${String(e)}`));
  await page.goto(WEB, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(3000);
  return page;
}

/**
 * Tap by testID — the VISIBLE one.
 *
 * `.filter({ visible: true })` is load-bearing, not decoration. React Navigation
 * keeps the screen you navigated away from MOUNTED, hidden with `display: none`,
 * and its test ids stay queryable — `getByTestId` is a plain attribute selector,
 * so unlike a role selector it matches straight into a hidden subtree. Without
 * the filter a locator can resolve to a control on the screen UNDERNEATH, which
 * will never become clickable; Playwright then retries for the full timeout and
 * the run dies at a step with nothing wrong with it. The sibling time-tracker's
 * equivalent suite was losing roughly one run in two to exactly this before it
 * was named, at clean HEAD.
 *
 * Note this is a stronger claim than the older advice in docs/DEV-TOOLING.md,
 * which said to prefer `getByTestId` over text locators. That does not help: a
 * test id matches hidden nodes just as happily. Only the visible filter excludes
 * the screen below.
 */
async function tap(page, testId, timeout = 20000) {
  const el = page.getByTestId(testId).filter({ visible: true }).first();
  await el.waitFor({ timeout });
  await el.click();
}

/*
 * A FILE OPENS: tapping it opens a tab of its own on the file itself, from a
 * link minted for the tap. The proof is the store serving that tab — a row
 * that merely exists, or a tab on a dead link, would pass anything less.
 * Returns the key the store served, or null.
 */
async function opens(page, name) {
  const served = page
    .context()
    .waitForEvent('response', {
      predicate: (r) => r.url().includes(`127.0.0.1:${PORTS.s3}/`) && r.request().resourceType() === 'document',
      timeout: 20000,
    })
    .catch(() => null);
  const tab = page.waitForEvent('popup', { timeout: 20000 }).catch(() => null);
  await tap(page, `attachment-open-${name}`);
  const [res, opened] = await Promise.all([served, tab]);
  watchPage(opened, `popup-${name}`);
  await opened?.close();
  if (!opened || !res || res.status() !== 200) return null;
  // Path-style: /<bucket>/<key>
  return decodeURIComponent(new URL(res.url()).pathname).split('/').slice(2).join('/');
}

/** The stored key of the file called `name` in a document's `files` map, from the emulator. */
const keyIn = (docs, name) =>
  docs
    .flatMap((d) => Object.values(d.fields.files?.mapValue?.fields ?? {}).map((f) => f.mapValue.fields))
    .find((f) => f.name.stringValue === name)?.storageKey.stringValue;

/** Same trap, same fix: `.first()` means document order, not "the one on screen". */
const sawText = (page, text, timeout = 20000) =>
  page
    .getByText(text, { exact: false })
    .filter({ visible: true })
    .first()
    .waitFor({ timeout });

/** Reads `read()` until `ok` holds of it, or `timeout` passes; the last value either way, for the check that follows to judge. */
async function until(read, ok, timeout = 15000, every = 250) {
  const deadline = Date.now() + timeout;
  let value = await read();
  while (!ok(value) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, every));
    value = await read();
  }
  return value;
}

/** A student's mark on the register as it is stored, by the session's title. */
const attendanceOf = async (name, title) => {
  const uid = (await readCollection('students')).find((d) => d.fields.displayName?.stringValue === name)?.name.split('/').pop();
  const sess = (await readCollection('sessions')).find((d) => d.fields.title?.stringValue === title);
  return sess?.fields.attendance?.mapValue?.fields?.[uid]?.stringValue;
};

/**
 * Correct a submitted register, to the mark being stored. The app asks first
 * when it has not yet heard who can play the recording, which a hand this
 * quick can meet (SessionDetailScreen, "asks first"): asked, this answers yes.
 */
const correctRegister = async (page, name, title, mark) => {
  await tap(page, `att-${name}-${mark}`);
  await tap(page, 'att-submit');
  const stored = await until(async () => {
    if (await shows(page, 'att-submit-confirm')) await tap(page, 'att-submit-confirm');
    return attendanceOf(name, title);
  }, (found) => found === mark);
  check(`the register says ${name} is ${mark}`, stored === mark, String(stored));
};

/** Home by URL. Since the linking config landed the stack IS browser history,
 *  so goBack() works too — this goes to `/`, which is the Home path.
 *
 *  `settle` holds the page that many ms once it has loaded, so its listeners
 *  have answered: a count of zero, or a row that is gone, is also what a page
 *  that has not loaded yet shows. A caller whose next step waits for what it
 *  needs passes 0. */
async function goHome(page, settle = 3000) {
  await page.goto(WEB, { waitUntil: 'domcontentloaded' });
  if (settle > 0) await page.waitForTimeout(settle);
}

/** Admin: Courses → Autumn 2026 → Hikam Foundations, from home. Reused a lot. */
async function openHikam(page) {
  await goHome(page, 0);
  await tap(page, 'tab-courses');
  await tap(page, 'cohort-open-Autumn 2026');
  await page.getByTestId('course-open-Arabic I').filter({ visible: true }).first().waitFor({ timeout: 20000 }).catch(() => {});
  // Archived, it is in the closed section at the bottom.
  if (!(await shows(page, 'course-open-Hikam Foundations'))) await tap(page, 'courses-archived');
  await tap(page, 'course-open-Hikam Foundations');
}

/**
 * Open one of the rows behind "More".
 *
 * Notification preferences, the audit history and sign out live in a sheet
 * rather than on a screen, so reaching them is two taps and the second one only
 * resolves once the sheet is up.
 */
async function more(page, option) {
  await tap(page, 'tab-more');
  await tap(page, option);
}

const shot = (page, name) => page.screenshot({ path: `${SHOTS}/${name}.png` });

/**
 * The screen's own H1 — what a pushed screen cannot share with the page before
 * it. By test id and visibility, not by role: the stack header's title is a
 * heading too, and the screens underneath keep theirs, hidden.
 */
const screenTitle = async (page) =>
  (await page.getByTestId('screen-title').filter({ visible: true }).first().innerText())
    .replace(/\s*›\s*$/, '')
    .trim();

/** Close the open menu or picker sheet by its corner ×. */
const closeSheet = (page) =>
  page.getByTestId('sheet-panel').filter({ visible: true }).getByRole('button', { name: 'Close' }).click();

/** A student's home has opened: its own title, which no other screen shares (the tab says it too). */
const onToDo = (page, timeout = 25000) =>
  page.getByTestId('screen-title').filter({ visible: true, hasText: /^To do$/ }).first().waitFor({ timeout });

/**
 * A page's visible text, with non-breaking punctuation normalised.
 *
 * Dates inside a sentence are rendered with non-breaking hyphens so a narrow
 * card cannot split "listen by 2026-" from "09-26" (`unbreakableDate`). They
 * look identical and read identically; they are simply not the characters an
 * assertion types. Normalising here keeps every check written the way a person
 * would write the date.
 */
const bodyText = async (page) =>
  (await page.locator('body').innerText()).replace(/\u2011/g, '-').replace(/\u00A0/g, ' ');

/**
 * WHICH SCREEN A SIGN-IN REACHES FIRST: the institute's rules, or the app.
 *
 * A wait for the app alone cannot tell "went straight in" from "met the rules
 * and was let through", and a wait for the rules alone cannot fail on an
 * account that skips them. The race answers which came up, so a check on it
 * goes red either way the gate is wrong.
 */
const firstOf = (page, ...testIds) =>
  Promise.race(
    testIds.map((id) =>
      page
        .getByTestId(id)
        .filter({ visible: true })
        .first()
        .waitFor({ timeout: 30000 })
        .then(() => id),
    ),
  ).catch(() => 'neither');

/** The rules as the server recorded them on an account: the version and when, or null. */
async function acceptanceOf(collection, field, value) {
  const rec = (await readCollection(collection)).find((d) => d.fields[field]?.stringValue === value);
  const version = Number(rec?.fields.rulesVersion?.integerValue ?? 0);
  const at = Number(rec?.fields.rulesAcceptedAt?.integerValue ?? 0);
  return version ? { version, at } : null;
}

/**
 * THE RULES, AGREED TO, on a page showing them: "I agree", then the app.
 * Every account in this run meets the rules once, at its first sign-in.
 */
async function agreeToRules(page, appMarker) {
  await tap(page, 'rules-agree');
  await page.getByTestId(appMarker).filter({ visible: true }).first().waitFor({ timeout: 30000 });
}

rmSync(SHOTS, { recursive: true, force: true });
mkdirSync(SHOTS, { recursive: true });
ensureAudioFixture();
ensureVideoFixture();
ensureHevcFixture();

/**
 * The sign-in functions started once, by an account nobody uses, before the
 * first sign-in a check depends on. With every worker cold, `onUserCreate`
 * writes the account's record in the same instant the page begins to listen
 * for it, and the Firestore EMULATOR then never reports that write, to the
 * listener or to the reads that share its target: the page waits for ever on
 * "Setting up your account" (once in three cold starts, never in twelve warm
 * sign-ins; 2026-12-15).
 */
async function warmSignIn() {
  const email = 'warm-up@oursabeel.com';
  const idToken = JSON.stringify({ sub: email, email, email_verified: true, name: 'Warm up' });
  const res = await fetch(`${AUTH}/identitytoolkit.googleapis.com/v1/accounts:signInWithIdp?key=any`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      postBody: `id_token=${encodeURIComponent(idToken)}&providerId=google.com`,
      requestUri: 'http://localhost',
      returnSecureToken: true,
    }),
  });
  if (!res.ok) throw new Error(`the warm-up sign-in was refused: ${res.status} ${await res.text()}`);
  await until(() => readCollection('staffUsers'), (docs) => docs.length > 0, 60000);
}
await reset();
await warmSignIn();
await reset();

// ---------------------------------------------------------------- identity --
console.log('\nIdentity');
const admin = await newSession('admin');
await shot(admin, '01-signin');
check('sign-in screen renders', (await bodyText(admin)).includes('Sign in with Google'));

// The privacy policy is one tap from the sign-in screen, where a reviewer with
// no account reaches it (Apple 5.1.1(i)). The live page is not this stack's to
// serve, so its tab is answered here and only the address it opened judged.
await admin.context().route(PRIVACY_URL, (r) => r.fulfill({ status: 200, contentType: 'text/html', body: 'privacy' }));
const privacyTab = admin.waitForEvent('popup', { timeout: 20000 }).catch(() => null);
await tap(admin, 'signin-privacy');
const privacyOpened = await privacyTab;
watchPage(privacyOpened, 'privacy');
check('the sign-in screen opens the privacy policy in a tab of its own', privacyOpened?.url() === PRIVACY_URL, privacyOpened?.url());
await privacyOpened?.close();
await admin.context().unroute(PRIVACY_URL);

await tap(admin, 'dev-signin-first-admin');
// A minute, not the usual twenty seconds: the run's first sign-in meets both
// blocking functions (beforeSignUp, beforeSignIn) cold, and the Functions
// emulator starts a worker for each, which took longer than twenty seconds on
// a run straight after the emulators came up.
await sawText(admin, 'Waiting for approval', 60000);
check(
  'first staff sign-in lands PENDING — domain membership grants nothing',
  await showsText(admin, 'Waiting for approval'),
);
await shot(admin, '02-pending');

const boot = await fetch(`${FN}/bootstrapAdmin`);
/*
 * APPROVED, THE ACCOUNT MEETS THE INSTITUTE'S RULES before any screen of the
 * app, and nothing past them exists until it agrees: not the bar, and not a
 * screen reached by its address. The agreement is the server's record, on
 * the account, so it is read back from there.
 */
const adminFirst = await firstOf(admin, 'rules-agree', 'tab-courses');
check('bootstrapAdmin promotes and the gate lifts LIVE, with no sign-out', boot.status === 200 && adminFirst !== 'neither');
check('an approved account meets the institute’s rules before anything else', adminFirst === 'rules-agree', adminFirst);
check('the rules stand in place of the app: no bar, no rail', !(await shows(admin, 'tab-more')));
const rulesWords = await bodyText(admin);
check(
  'the rules say who the app is for, who sees a post, what they forbid, and where Report a problem is',
  /staff and students/.test(rulesWords) &&
    /members of your class/.test(rulesWords) &&
    /never abuse another member\. The institute tolerates neither\./.test(rulesWords) &&
    /Report a problem in More/.test(rulesWords),
  rulesWords.replace(/\s+/g, ' ').slice(0, 200),
);
await shot(admin, '03-rules');
await admin.goto(`${WEB}cohorts`, { waitUntil: 'domcontentloaded' });
check(
  'an address past the rules lands on the rules, not on the screen it names',
  (await firstOf(admin, 'rules-agree', 'cohorts-add')) === 'rules-agree' && !(await shows(admin, 'tab-more')),
);
check('nothing is recorded before "I agree"', (await acceptanceOf('staffUsers', 'email', FIRST_ADMIN_EMAIL)) === null);
/*
 * THE SERVER'S ANSWER LIFTS THE GATE, not the profile listener's word of it.
 * An approval has just changed this account's claims, which can cost the
 * listener an update: once in CI the agreement was recorded and the rules
 * stood there for good, "I agree" dead under them. Here the listener has
 * nothing to say at all: the answer is given to the page and never recorded,
 * so a page opened afresh meets the rules again.
 */
await admin.route('**/acceptRules', (route) =>
  route.request().method() === 'OPTIONS'
    ? route.continue()
    : route.fulfill({ headers: { 'access-control-allow-origin': '*' }, json: { result: { rulesAcceptedAt: Date.now() } } }),
);
await tap(admin, 'rules-agree');
check(
  '"I agree" goes on to the app at the server’s answer, though nothing else says so',
  (await firstOf(admin, 'tab-courses')) === 'tab-courses',
);
await admin.unroute('**/acceptRules');
await admin.reload({ waitUntil: 'domcontentloaded' });
check('and it is the record that counts: unrecorded, the rules are back', (await firstOf(admin, 'rules-agree', 'tab-courses')) === 'rules-agree');
await agreeToRules(admin, 'tab-courses');
const adminAgreed = await acceptanceOf('staffUsers', 'email', FIRST_ADMIN_EMAIL);
check(
  '"I agree" opens the app, and the server records the rules’ version and the time on the account',
  (await shows(admin, 'tab-courses')) && adminAgreed?.version === RULES_VERSION && adminAgreed.at > Date.now() - 120_000,
  JSON.stringify(adminAgreed),
);
await shot(admin, '03-home-admin');

/*
 * A READY SESSION POLLS NOTHING.
 *
 * While an account is gated the app force-refreshes its token and re-reads the
 * profile every three seconds — that is how an approval is noticed at all, since
 * setting custom claims disrupts the in-flight listener. Once the gate lifts it
 * has to STOP, and it did not: the arming `else` bound to the push-registration
 * test, so every healthy session ran a forced token refresh plus a profile read
 * every three seconds for as long as it stayed open. Nothing on screen shows it,
 * which is why it is measured here rather than looked at.
 */
let tokenRefreshes = 0;
const countRefresh = (req) => {
  if (/securetoken|\/v1\/token/.test(req.url())) tokenRefreshes += 1;
};
admin.on('request', countRefresh);
await admin.waitForTimeout(9000);
admin.off('request', countRefresh);
check(
  'an approved session stops polling — no token refresh in nine idle seconds',
  tokenRefreshes === 0,
  `${tokenRefreshes} refresh(es); the gated poll runs every 3s, so a live one shows 3`,
);

const again = await fetch(`${FN}/bootstrapAdmin`);
check('bootstrapAdmin refuses a second call', again.status === 409);

// A second staff member, approved from the admin's session.
const mgr = await newSession('mgr');
/*
 * ITS FIRST POLL FAILS. A new staff account has no role in its first token,
 * so the session's poll is the only thing that finds one, and the first poll
 * is called directly, not by the timer that re-arms it. A connection dropping
 * at that moment left the account on the sign-in screen, signed in, until a
 * reload. Its first token refresh is refused here, once.
 */
const tokenRefresh = /securetoken/;
let refreshes = 0;
await mgr.route(tokenRefresh, (route) => (refreshes++ === 0 ? route.abort('internetdisconnected') : route.continue()));
await tap(mgr, 'dev-signin-manager');
await sawText(mgr, 'Waiting for approval');
await mgr.unroute(tokenRefresh);
check(
  'a new staff sign-in whose first poll fails still reaches its gate',
  refreshes >= 2 && (await showsText(mgr, 'Waiting for approval')),
  `${refreshes} token refresh request(s)`,
);
await tap(admin, 'tab-people');
await tap(admin, 'segment-staff');
await tap(admin, 'approve-manager@oursabeel.com');
const mgrFirst = await firstOf(mgr, 'rules-agree', 'tab-courses');
check('approving a pending manager un-gates THEIR session live, onto the institute’s rules', mgrFirst === 'rules-agree', mgrFirst);
await agreeToRules(mgr, 'tab-courses');
check('…and once the manager agrees, the app', await shows(mgr, 'tab-courses'));

// An off-domain account is refused at the door: the sign-up gate turns it
// away before any account exists, and the sign-in screen says which account
// to use. (The auth trigger behind the gate deletes one that got past it;
// `signInMessage.test.ts` holds what that path says.)
const outsider = await newSession('outsider');
await tap(outsider, 'dev-signin-outsider');
const outsiderTold = await outsider
  .getByText("That account can't sign in here", { exact: false })
  .first()
  .waitFor({ timeout: 30000 })
  .then(() => true, () => false);
check(
  'an off-domain sign-in is refused at the door, and told which account to use',
  outsiderTold && (await shows(outsider, 'dev-sign-in')),
  (await bodyText(outsider)).slice(0, 200),
);
// The promise itself: no account was made. Looked up as the Admin SDK would;
// an empty answer is the account not existing.
const outsiderLeft = await (
  await fetch(`${AUTH}/identitytoolkit.googleapis.com/v1/projects/${EMULATOR_PROJECT_ID}/accounts:lookup`, {
    method: 'POST',
    headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: ['someone@gmail.com'] }),
  })
).json();
check('…and no account was made', !outsiderLeft.users?.length && !outsiderLeft.error, JSON.stringify(outsiderLeft).slice(0, 200));

// A stranger self-registering with email/password is refused at the door.
//
// This is driven through the REST API rather than the UI because the app offers
// no sign-up control at all — which is exactly why it has to be tested this way:
// the absence of a button is not a control, and anyone can post to this
// endpoint with the public API key. The console setting that would close the
// endpoint (`disabledUserSignup`) also blocks a staff member's first Google
// sign-in, so the sign-up gate is what stands here, with the auth trigger
// behind it.
const strangerEmail = `stranger-${Date.now()}@example.com`;
const signUp = await fetch(
  `${AUTH}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=fake-api-key`,
  {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: strangerEmail, password: 'hunter2hunter2', returnSecureToken: true }),
  },
);
const signUpAnswer = await signUp.json();
check(
  'a self-signup is refused at the door',
  !signUp.ok && String(signUpAnswer.error?.message).includes(SIGN_UP_REFUSED),
  JSON.stringify(signUpAnswer).slice(0, 200),
);

// Asserted by trying to USE the credential, not by listing accounts.
//
// The first version of this check polled the emulator's
// /emulator/v1/projects/*/accounts endpoint — which is DELETE-only, so the GET
// returned `{"message":"Method GET not allowed"}`, `userInfo` was undefined, and
// the check passed unconditionally. It survived a deliberate mutation of the
// rule it was written to protect, which is the only reason it was caught.
// Signing in cannot be vacuous: either the credential works or it does not.
const strangerDenied = await until(
  async () => {
    const r = await fetch(
      `${AUTH}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=fake-api-key`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: strangerEmail, password: 'hunter2hunter2', returnSecureToken: true }),
      },
    );
    return (await r.json()).error?.message ?? '';
  },
  (denied) => denied !== '',
  20000,
  1000,
);
check(
  '…and no account was made — its credential works nowhere',
  strangerDenied === 'EMAIL_NOT_FOUND',
  strangerDenied || 'sign-in still succeeded',
);

// ------------------------------------------------------- academic structure --
console.log('\nAcademic structure');
await goHome(admin, 0);
await tap(admin, 'tab-courses');
// Creating is a header action that opens a sheet, not a form pinned above the
// list — so every one of these is a tap before it is a fill. The sheet closes
// itself on success, which is what makes the next `waitFor` meaningful.
await tap(admin, 'cohorts-add');
await admin.getByTestId('cohort-name').fill('Autumn 2026');
await tap(admin, 'cohort-create');
await tap(admin, 'cohort-open-Autumn 2026');
for (const name of ['Hikam Foundations', 'Arabic I']) {
  await tap(admin, 'courses-add');
  await admin.getByTestId('course-name').fill(name);
  await tap(admin, 'course-create');
  await admin.getByTestId(`course-open-${name}`).waitFor({ timeout: 20000 });
}
// BOTH of them, and the cohort they are in: "two courses" is the claim.
check(
  'a cohort and two courses are created',
  (await shows(admin, 'course-open-Hikam Foundations')) &&
    (await shows(admin, 'course-open-Arabic I')),
);
await shot(admin, '04-courses');

// Rename the cohort from its own page. The field is seeded from the live
// document and the title reads the same document, so the heading follows the
// write without a reload — and the list, reached fresh, carries the new name.
// Renamed BACK afterwards, because every later step opens `Autumn 2026` by name.
await tap(admin, 'cohort-rename-open');
await admin.getByTestId('cohort-rename').fill('Autumn 2026 — Term 1');
await tap(admin, 'cohort-rename-save');
await sawText(admin, 'Autumn 2026 — Term 1');
check('a cohort can be renamed, and its page follows the write live', await showsText(admin, 'Autumn 2026 — Term 1'));
await goHome(admin, 0);
await tap(admin, 'tab-courses');
await admin.getByTestId('cohort-open-Autumn 2026 — Term 1').waitFor({ timeout: 20000 }).catch(() => {});
check(
  'the cohort list carries the new name',
  await shows(admin, 'cohort-open-Autumn 2026 — Term 1'),
);
await tap(admin, 'cohort-open-Autumn 2026 — Term 1');
await tap(admin, 'cohort-rename-open');
// Seeded from the LIVE name each time the sheet opens.
check('the rename sheet opens on the name as it now is', (await admin.getByTestId('cohort-rename').inputValue()) === 'Autumn 2026 — Term 1');
await admin.getByTestId('cohort-rename').fill('Autumn 2026');
await tap(admin, 'cohort-rename-save');
// Exact, because the heading it replaces contains these words as a prefix.
await admin.getByText('Autumn 2026', { exact: true }).filter({ visible: true }).first().waitFor({ timeout: 20000 });
await goHome(admin, 0);
await tap(admin, 'tab-courses');
await admin.getByTestId('cohort-open-Autumn 2026').waitFor({ timeout: 20000 });

// ------------------------------------------------------- browser history --
// Back used to leave the site: with no `linking` config React Navigation never
// touches history, so the whole app sat in one entry. Every screen now has a
// path, which also means the params must stay ids — a document param serialises
// to "[object Object]" in the URL and comes back as that string.
const path = () => new URL(admin.url()).pathname;
await goHome(admin, 0);
await tap(admin, 'tab-courses');
check('navigating pushes a real URL', path() === '/cohorts', path());
await tap(admin, 'cohort-open-Autumn 2026');
await admin.waitForURL((u) => /^\/cohorts\/.+/.test(u.pathname), { timeout: 15000 }).catch(() => {});
const cohortUrl = admin.url();
check('a cohort is addressable', /^\/cohorts\/.+/.test(path()), path());
await tap(admin, 'course-open-Hikam Foundations');
await admin.waitForURL((u) => /^\/courses\/.+/.test(u.pathname), { timeout: 15000 }).catch(() => {});
const courseUrl = admin.url();
check('a course is addressable', /^\/courses\/.+/.test(path()), path());

await admin.goBack();
await admin.waitForURL((u) => u.href === cohortUrl, { timeout: 15000 }).catch(() => {});
check('Back returns to the cohort rather than leaving the site', admin.url() === cohortUrl, path());
await admin.goForward();
await admin.waitForURL((u) => u.href === courseUrl, { timeout: 15000 }).catch(() => {});
check('Forward returns to the course', admin.url() === courseUrl, path());

// Cold-loading a deep URL must land on that screen, which only works because the
// screen resolves its documents from the id rather than a passed-in snapshot.
await admin.goto(courseUrl, { waitUntil: 'domcontentloaded' });
// The course page's own tabs, not a name the home screen lists as well.
await admin.getByTestId('nav-sessions').waitFor({ timeout: 20000 });
check(
  'a course URL opened cold renders that course',
  (await screenTitle(admin)) === 'Hikam Foundations',
  path(),
);
// A URL whose subject is gone must SAY so. The screens resolve their subject
// from the id, and a live document read is empty both while it is in flight and
// when there is nothing there — so without the resolved flag this spins for
// ever, which is what a student would see when a recording they had open is
// unpublished out from under them.
await admin.goto(`${WEB}courses/no-such-course-id`, { waitUntil: 'domcontentloaded' });
await sawText(admin, 'not available', 30000).catch(() => {});
check(
  'a URL pointing at something deleted says so instead of loading for ever',
  (await bodyText(admin)).toLowerCase().includes('not available'),
);

// Leave the browser back on the cohort, where the next section starts from.
await admin.goto(cohortUrl, { waitUntil: 'domcontentloaded' });

// Scope ONE course to the manager.
//
// The toggle is asserted from the ADMIN's own screen, three times, because the
// screen used to render a CourseRow frozen at navigation time: the tick never
// moved (so the write looked like it had failed), and every toggle recomputed
// the manager list from that same pre-change array, so each one silently undid
// the last. Checking only that the manager ends up scoped would pass on the
// broken build — the first write does land. The third tap is what proves the
// list is live: computed from a stale array, "remove" sends the array that adds
// them, and they stay a manager forever.
await tap(admin, 'course-open-Hikam Foundations');
const mgrTick = admin.getByTestId('course-manager-manager@oursabeel.com');
// The row follows the live course document, which the callable writes: it
// reads `want` only once the write has landed, or the last state it saw.
const tickState = (want) => until(() => mgrTick.getAttribute('aria-checked'), (state) => state === want);
await tap(admin, 'course-manager-manager@oursabeel.com');
check('assigning a manager ticks the row live, without leaving the screen', (await tickState('true')) === 'true');
await tap(admin, 'course-manager-manager@oursabeel.com');
check('un-assigning clears it — the next write reads the LIVE list', (await tickState('false')) === 'false');
await tap(admin, 'course-manager-manager@oursabeel.com');
check('re-assigning ticks it again', (await tickState('true')) === 'true');
/*
 * EVERY MANAGER THE COUNT COUNTS IS ON THE LIST, ADMINS INCLUDED. A course's
 * managers get its reminders and its work to grade, and an admin among them
 * was counted in "Managers (N)" and listed nowhere. The admin's own row is
 * offered, marked; ticked, it is listed and counted. It is taken off again, so
 * the rest of the run sees an admin who manages no class.
 */
const adminTick = `course-manager-${FIRST_ADMIN_EMAIL}`;
const managerFigures = () =>
  admin.evaluate(() => {
    const rows = [...document.querySelectorAll('[data-testid^="course-manager-"]')].filter((e) => e.checkVisibility());
    return {
      counted: Number(/Managers \((\d+)\)/i.exec(document.body.innerText)?.[1]),
      ticked: rows.filter((e) => e.getAttribute('aria-checked') === 'true').length,
    };
  });
check(
  'the admin’s own row is offered, marked as an admin',
  (await admin.getByTestId(adminTick).filter({ visible: true }).first().innerText()).includes('· admin'),
);
await tap(admin, adminTick);
const withAdmin = await until(managerFigures, (figures) => figures.ticked === 2 && figures.counted === 2);
check(
  'an admin ticked as a manager is listed and counted: every manager counted is ticked on the list',
  (await admin.getByTestId(adminTick).getAttribute('aria-checked')) === 'true' &&
    withAdmin.ticked === 2 &&
    withAdmin.counted === 2,
  JSON.stringify(withAdmin),
);
await tap(admin, adminTick);
const withoutAdmin = await until(managerFigures, (figures) => figures.ticked === 1 && figures.counted === 1);
check('…and taken off again', withoutAdmin.ticked === 1 && withoutAdmin.counted === 1, JSON.stringify(withoutAdmin));
await shot(admin, '05-course-detail');

await tap(mgr, 'tab-courses');
await mgr.getByTestId('course-open-Hikam Foundations').waitFor({ timeout: 20000 });
await mgr.waitForTimeout(1500);
// innerText returns only VISIBLE text, so retained nodes from the previous
// screen cannot make this pass spuriously.
const mgrSees = await bodyText(mgr);
// These two are UI checks, NOT security checks, and the distinction matters.
// useMyCourses() filters with array-contains in the QUERY, so this list would
// look correct even if the rule let any staff member read any course — verified
// by widening the rule and watching these still pass.
//
// The security boundary is asserted in functions/test/integration/
// rules.structure.test.ts, which IS mutation-tested against exactly that change.
check('the manager\'s course list shows the course they are scoped to', mgrSees.includes('Hikam Foundations'));
check('the manager\'s course list omits courses they are not scoped to', !mgrSees.includes('Arabic I'));
await shot(mgr, '06-my-courses');

// --------------------------------------------------------------- enrolment --
console.log('\nEnrolment');
await goHome(admin, 0);
await tap(admin, 'tab-people');
await tap(admin, 'students-add');
await admin.getByTestId('student-name').fill('Fatima Ahmed');
await admin.getByTestId('student-email').fill('fatima@example.com');
await tap(admin, 'enrol-in-Hikam Foundations');
await tap(admin, 'student-create');
await sawText(admin, 'Account created');
check(
  'a student is created and enrolled in one step',
  await showsText(admin, 'Account created'),
);
await shot(admin, '07-students');

await openHikam(admin);
await sawText(admin, 'Fatima Ahmed');
check('the roster shows the enrolled student', await showsText(admin, 'Fatima Ahmed'));
await shot(admin, '08-roster');

// The student sets a password from the emailed link and signs in. Redeemed
// through the same endpoint the SDK's confirmPasswordReset() calls, so this
// tests the real link rather than the emulator's own reset page markup.
const oob = await (await fetch(`${AUTH}/emulator/v1/projects/${EMULATOR_PROJECT_ID}/oobCodes`)).json();
const reset0 = (oob.oobCodes ?? []).filter((c) => c.email === 'fatima@example.com').pop();
const redeem = await fetch(
  `${AUTH}/identitytoolkit.googleapis.com/v1/accounts:resetPassword?key=fake-api-key`,
  {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ oobCode: reset0?.oobCode, newPassword: 'StudentPass123!' }),
  },
);
check('a set-password link is issued and redeemable', redeem.status === 200);

const student = await newSession('student');
await student.getByTestId('signin-email').fill('fatima@example.com');
await student.getByTestId('signin-password').fill('StudentPass123!');
await tap(student, 'signin-student');
// A student's first sign-in meets the rules too, before a single screen they
// could hand work in from; a work address does not get past them.
const fatimaFirst = await firstOf(student, 'rules-agree', 'tab-todo');
check('the student signs in with their own password, and meets the institute’s rules first', fatimaFirst === 'rules-agree', fatimaFirst);
await student.goto(`${WEB}my-classes`, { waitUntil: 'domcontentloaded' });
check(
  'a student’s address past the rules lands on the rules',
  (await firstOf(student, 'rules-agree', 'tab-classes')) === 'rules-agree' && !(await shows(student, 'tab-more')),
);
await agreeToRules(student, 'tab-todo');
await student.goto(WEB, { waitUntil: 'domcontentloaded' });
// The student lands on their task home ("To do"), not a staff greeting.
await onToDo(student);
check('the student signs in with their own password', (await screenTitle(student)) === 'To do');
await student.reload({ waitUntil: 'domcontentloaded' });
check('once agreed, a reload goes straight into the app', (await firstOf(student, 'rules-agree', 'tab-todo')) === 'tab-todo');
await shot(student, '09-home-student');

// ------------------------------------------------ session, attendance, publish --
console.log('\nSession, attendance, and the publish fan-out');
await openHikam(admin);
await tap(admin, 'nav-sessions');
await tap(admin, 'sessions-add');
await admin.getByTestId('session-title').fill('Session 1');
await tap(admin, 'session-create');
// A create sheet that stays open covers the list it just added to — its
// backdrop swallows every tap, and the failure reads as "the row never
// appeared" rather than "the sheet never closed".
await admin.getByTestId('session-create').waitFor({ state: 'detached', timeout: 15000 });
check('a create sheet closes itself on success', !(await shows(admin, 'session-create')));
/*
 * THE WORK QUEUE, WITH SOMETHING BLOCKING ACCESS IN IT.
 *
 * A session exists whose attendance has not been submitted, which is exactly
 * the state Today ranks first and the only thing in the app that carries a
 * count on the navigation. Checked here, before attendance is taken, because
 * this is the one moment in the whole suite when that state exists.
 */
await goHome(admin, 0);
await admin.getByTestId('tab-today-badge').waitFor({ timeout: 20000 });
// The queue's rows are read next, and may land after the badge does.
const queueText = await until(
  () => bodyText(admin),
  (text) => /attendance not taken/i.test(text) && /Session 1/.test(text),
);
check(
  'Today counts a session whose attendance is not taken, and names it',
  (await admin.getByTestId('tab-today-badge').innerText()).trim() === '1' &&
    /attendance not taken/i.test(queueText) &&
    /Session 1/.test(queueText),
  queueText.replace(/\n+/g, ' | ').slice(0, 200),
);

await openHikam(admin);
await tap(admin, 'nav-sessions');
await tap(admin, 'session-open-Session 1');

// Take attendance: mark the enrolled student EXCUSED — the only mark that opens
// a recording to a student — and submit. Nobody is granted anything yet: there
// is no published recording.
await admin.getByTestId('att-Fatima Ahmed-excused').waitFor({ timeout: 15000 });
await tap(admin, 'att-Fatima Ahmed-excused');
/*
 * MARKS NOT SUBMITTED ARE HELD. Back dropped them without a word, and the
 * register came back with everyone Present. Held, Stay keeps them.
 */
await admin.goBack();
const registerHeld = await admin
  .getByTestId('leave-confirm')
  .waitFor({ timeout: 10000 })
  .then(() => true, () => false);
if (registerHeld) await tap(admin, 'leave-stay');
check(
  'Back over unsubmitted register marks asks first, and Stay keeps them',
  registerHeld &&
    (await admin.getByTestId('att-Fatima Ahmed-excused').filter({ visible: true }).first().getAttribute('aria-checked')) === 'true',
);
await tap(admin, 'att-submit');
// Until the register is IN, not for a time: the reload below would cut off a
// submit still on its way, which on a busy machine takes longer than any wait.
await until(
  async () => (await readCollection('sessions')).find((d) => d.fields.title?.stringValue === 'Session 1')?.fields.attendanceSubmittedAt,
  (at) => at?.integerValue !== undefined,
  30000,
);
check(
  'submitting attendance before a recording exists grants nobody',
  (await activeAssignments()).length === 0,
);

// The queue is LIVE: the blocking row and its count go the moment the register
// is submitted, from a screen the reader is not even looking at. A badge that
// lingers over work already done is worse than no badge, which is why this is
// two listeners rather than a read on arrival.
await goHome(admin);
await admin.getByTestId('tab-today-badge').waitFor({ state: 'detached', timeout: 15000 }).catch(() => {});
await admin.waitForTimeout(2500);
// A POSITIVE CONTROL WITH THE NEGATIVE. `count() === 0` alone passes if the bar
// failed to render, if the session signed out, or if the queue's listeners were
// refused — every way of breaking it looks like success.
check(
  'the blocking count clears once attendance is submitted',
  (await admin.getByTestId('tab-today').count()) === 1 &&
    (await admin.getByTestId('tab-today-badge').count()) === 0,
  (await bodyText(admin)).replace(/\n+/g, ' | ').slice(0, 160),
);
/*
 * A CLASS THAT WAS NOT RECORDED LEAVES THE QUEUE — and comes back if it was.
 *
 * Right here the session has its register in and no audio, which is the state
 * that used to be permanent: Today's "no recording yet" row has no expiry, and
 * the morning "attendance still not taken" message goes on regardless, so a
 * meeting nobody recorded stayed on the landing screen for the life of the
 * course. The only escape was deleting the session, which takes that day's
 * register with it.
 *
 * ASSERTED IN BOTH DIRECTIONS, from the queue rather than from the session page:
 * the row is what a manager sees every morning, and a control that changes a
 * field without changing the screen has fixed nothing.
 */
await goHome(admin, 0);
const sessionOneId = (await readCollection('sessions')).find(
  (d) => d.fields.title?.stringValue === 'Session 1',
)?.name.split('/').pop();
check('the run knows which session it is asserting about', !!sessionOneId);
const queueRow = admin.getByTestId(`today-rec-${sessionOneId}`);
await queueRow.waitFor({ timeout: 20000 });
check('Today asks for the recording of a class that has met', await queueRow.isVisible());

await openHikam(admin);
await tap(admin, 'nav-sessions');
await tap(admin, 'session-open-Session 1');
await tap(admin, 'session-not-recorded');
await sawText(admin, 'This class was not recorded', 20000);
await goHome(admin);
await queueRow.waitFor({ state: 'detached', timeout: 20000 });
check(
  'marking it not recorded takes the row off Today',
  (await admin.getByTestId(`today-rec-${sessionOneId}`).count()) === 0,
);
await shot(admin, '10a-not-recorded');

// Reversible, and the upload below needs it back.
await openHikam(admin);
await tap(admin, 'nav-sessions');
await tap(admin, 'session-open-Session 1');
await tap(admin, 'session-recorded-after-all');
await sawText(admin, 'No recording yet', 20000);
await goHome(admin, 0);
await queueRow.waitFor({ timeout: 20000 });
check('and "it was recorded after all" puts it back', await queueRow.isVisible());

// Back to the session — the upload continues from there.
await openHikam(admin);
await tap(admin, 'nav-sessions');
await tap(admin, 'session-open-Session 1');
await shot(admin, '10-attendance');

// Upload the recording to the session: choose the file, see it listed, send it.
const chooser = admin.waitForEvent('filechooser');
await tap(admin, 'recording-upload');
await (await chooser).setFiles(AUDIO_FIXTURE);
await admin.getByTestId('upload-start').waitFor({ timeout: 10000 });
check('the chosen file is listed before anything is sent', /audio · \d+\.\d\u00a0MB/.test(await admin.getByTestId('upload-row-0').innerText()));
await shot(admin, '10b-upload-chosen');
await tap(admin, 'upload-start');
// Play appears only once `finalizeRecordingUpload` has confirmed the file —
// the one signal on screen that the upload is complete.
await admin.getByTestId('recording-play').waitFor({ timeout: 90000 });
await admin.getByTestId('upload-done').waitFor({ timeout: 20000 });
await tap(admin, 'upload-done');
const recs = await readCollection('recordings');
const rf = recs[0]?.fields ?? {};
/*
 * Sized against the file that was actually uploaded, not a literal.
 *
 * This asserted `sizeBytes === '3049585'` — the exact byte count of one ffmpeg
 * build's output. That made the whole suite unrunnable anywhere ffmpeg is
 * missing: E2E_AUDIO is offered as the escape hatch two hundred lines up, and
 * any fixture you point it at fails here. Reading the fixture's own size keeps
 * the check strict — it still proves the app recorded the REAL file rather than
 * a default — while letting the documented escape hatch work.
 */
const fixtureBytes = statSync(AUDIO_FIXTURE).size;
// The file is the recording's one media item; its size is the item's.
const items = Object.values(rf.media?.mapValue?.fields ?? {}).map((v) => v.mapValue?.fields ?? {});
const item = items[0] ?? {};
check(
  'duration and size are recorded from the real file',
  items.length === 1 &&
    item.status?.stringValue === 'ready' &&
    rf.durationSec?.integerValue === String(AUDIO_SECONDS) &&
    item.sizeBytes?.integerValue === String(fixtureBytes),
  `items=${items.length} status=${item.status?.stringValue} ` +
    `duration=${rf.durationSec?.integerValue} (want ${AUDIO_SECONDS}) ` +
    `size=${item.sizeBytes?.integerValue} (fixture is ${fixtureBytes})`,
);
check('the recording is linked to its session', !!rf.sessionId?.stringValue);

// Publish it. The publish fan-out TRIGGER now sees a published recording AND a
// submitted attendance, so it grants the excused student. This is the one place
// the real onRecordingWritten runs (the integration tests exercise the logic).
await tap(admin, 'recording-published');
await until(() => readCollection('recordings'), (docs) => docs[0]?.fields.status?.stringValue === 'published');
check(
  'publishing sets the status',
  (await readCollection('recordings'))[0].fields.status.stringValue === 'published',
);
const assignments = await until(activeAssignments, (found) => found.length > 0);
check(
  'publishing fans out a grant to the EXCUSED student (real trigger)',
  assignments.length === 1,
  `${assignments.length} active assignment(s)`,
);
await shot(admin, '11-session-published');

// The student plays it. Same session that set its own password above.
// `next-up-`, not `task-`: the home screen promotes the most urgent recording
// still open to a hero card and drops it from the grouped list, so while this
// one is incomplete and in date it exists under that handle and no other.
await goHome(student, 0);
await student.getByTestId('next-up-Session 1').waitFor({ timeout: 15000 });
/*
 * ON A SLOW LINK: the file is held back six seconds, as a long recording's
 * index is on a phone's connection. Play is greyed out no longer: a tap is
 * taken, a ring turns round the button, the wait is said after a few
 * seconds, and the recording starts by itself once it can.
 */
const slowMedia = new RegExp(`:${PORTS.s3}/`);
await student.route(slowMedia, async (route) => {
  await new Promise((resolve) => setTimeout(resolve, 6000));
  await route.continue().catch(() => undefined);
});
await tap(student, 'next-up-Session 1');
await student.getByTestId('player-play').waitFor({ timeout: 25000 });
check(
  'a student reaches the player for their required recording',
  await shows(student, 'player-play'),
);
await tap(student, 'player-play');
const ringTurning = await shows(student, 'player-waiting');
await student.waitForTimeout(3500);
const waitSaid = await student.getByTestId('player-preparing').innerText().catch(() => '');
await shot(student, '12-player-preparing');
await student.unroute(slowMedia);
check(
  'Play is taken while the file is on its way, with a ring round it, and a long wait is said',
  ringTurning && /slow connection/.test(waitSaid) && /start by itself/.test(waitSaid),
  `ring ${ringTurning}, "${waitSaid}"`,
);
await shot(student, '12-player');

/** Elapsed time as seconds, read from the player's own readout. */
const elapsedSeconds = async (page) => {
  const raw = (await page.getByTestId('player-elapsed').innerText()).trim();
  const [m, s] = raw.split(':').map(Number);
  return (m || 0) * 60 + (s || 0);
};

// No second tap: it starts by itself. The check is a floor, so the readout is
// polled until it clears it; a recording that never starts stays at its start.
const advanced = await until(() => elapsedSeconds(student), (seconds) => seconds >= 3, 30000);
check(
  'the recording starts by itself once it can, and plays (a signed URL streamed)',
  advanced >= 3,
  `elapsed ${advanced}s`,
);

// Skip forward, then confirm progress is persisted.
await tap(student, 'player-forward');
const progressDocs = await until(() => readCollection('listeningProgress'), (docs) => docs.length === 1);
check('progress is persisted for the student', progressDocs.length === 1,
  `${progressDocs.length} progress docs`);

// Seek by pressing the scrubber near 75%. On web this is a hand-rolled
// PanResponder bar (the native @react-native-community/slider has no web build,
// so Scrubber.web.tsx is the seam); pressing commits a seek to that position
// through the same grant→onSeek path a drag uses. A synthetic playwright drag
// can't feed react-native-web's gesture delta, so the press is what is reliably
// driveable here — the seek itself is what we are asserting.
const midY = (b) => b.y + b.height / 2;
const bar = await student.getByTestId('player-scrubber').boundingBox();
await student.mouse.move(bar.x + bar.width * 0.75, midY(bar));
await student.mouse.down();
await student.waitForTimeout(250);
await student.mouse.up();
await student.waitForTimeout(2500);
const seekedTo = await elapsedSeconds(student);
check(
  'pressing the scrubber seeks to that position',
  seekedTo > 470 && seekedTo < 610,
  `landed at ${seekedTo}s (~75% of 720s)`,
);
await tap(student, 'player-play'); // pause, so the saved position settles
await student.waitForTimeout(1000);

/*
 * THE BOOKMARK: the place a student chooses to come back to, on any device.
 * The place itself is each device's own; this is the one kept with the
 * account, and set here it is offered after signing out below.
 */
const bookmarkedAt = await elapsedSeconds(student);
await tap(student, 'player-bookmark');
const marks = await until(() => readCollection('bookmarks'), (docs) => docs.length === 1);
const bookmarkSec = Math.floor(Number(marks[0]?.fields.positionMs?.integerValue) / 1000);
check(
  'a student bookmarks their place, and the player says it is bookmarked here',
  marks.length === 1 &&
    Math.abs(bookmarkSec - bookmarkedAt) <= 1 &&
    /Bookmarked here/.test(await student.getByTestId('player-bookmark').innerText()) &&
    (await student.getByTestId('player-go-bookmark').count()) === 0,
  `${marks.length} bookmark(s) at ${bookmarkSec}s, player at ${bookmarkedAt}s`,
);

/*
 * A VIDEO OF THE SAME STRETCH OF CLASS, uploaded by staff onto the PUBLISHED
 * recording as another version of Part 1 — with an iPhone's HEVC video
 * beside it, which the server must refuse with how to export it instead. The
 * student's open player picks the new version up from the live recording.
 * Switching to it must keep their place, show the picture, and play;
 * switching back must keep it again.
 */
await tap(admin, 'recording-add');
const moreFiles = admin.waitForEvent('filechooser');
await tap(admin, 'recording-upload');
await (await moreFiles).setFiles([VIDEO_FIXTURE, HEVC_FIXTURE]);
await admin.getByTestId('upload-place-0-v1').waitFor({ timeout: 10000 });
await tap(admin, 'upload-place-0-v1');
await tap(admin, 'upload-start');
await admin.getByTestId('upload-done').waitFor({ timeout: 120000 });
const videoRow = await admin.getByTestId('upload-row-0').innerText();
const hevcRow = await admin.getByTestId('upload-row-1').innerText();
check('staff add a video version to a published recording', /Added/.test(videoRow), videoRow.replace(/\n/g, ' | '));
check(
  'an iPhone HEVC video is refused with how to export it instead',
  /Export it as MP4 \(H\.264\)/.test(hevcRow),
  hevcRow.replace(/\n/g, ' | '),
);
await shot(admin, '11b-upload-results');
await tap(admin, 'upload-done');
const playedDoc = (await readCollection('recordings'))[0];
const playedItems = Object.entries(playedDoc.fields.media.mapValue.fields).map(([id, v]) => ({ id, f: v.mapValue.fields }));
check(
  'the refused file left nothing on the recording',
  playedItems.length === 2 && playedItems.every(({ f }) => f.status.stringValue === 'ready'),
  playedItems.map(({ f }) => `${f.version.stringValue}:${f.status.stringValue}`).join(', '),
);
const audioItemId = playedItems.find(({ f }) => f.version.stringValue === 'audio')?.id;
const videoItemId = playedItems.find(({ f }) => f.version.stringValue === 'video')?.id;
await student.getByTestId(`player-version-${videoItemId}`).waitFor({ timeout: 15000 });
const beforeSwitch = await elapsedSeconds(student);
await tap(student, `player-version-${videoItemId}`);
await student.getByTestId('player-video').waitFor({ timeout: 15000 });
await student.waitForTimeout(2500);
const afterSwitch = await elapsedSeconds(student);
const picture = await student.evaluate((id) => {
  const v = document.querySelector('[data-testid="player-video"] video');
  return v ? { w: v.videoWidth, src: v.currentSrc.includes(id) } : null;
}, videoItemId);
check(
  'switching to the video keeps the place and shows the picture',
  Math.abs(afterSwitch - beforeSwitch) <= 2 && picture?.w === 160 && picture?.src === true,
  `before ${beforeSwitch}s, after ${afterSwitch}s, picture ${JSON.stringify(picture)}`,
);
await shot(student, '12b-player-video');

/*
 * A TITLE TOO LONG FOR ITS LINE, in Arabic, which the institute teaches in.
 * At rest it shows its BEGINNING, which is its right end, and it slides on
 * the browser's compositor: moved from JavaScript every frame, a long title
 * kept a phone's main thread a tenth busy for as long as the player was open.
 */
const recordingDocId = (await readCollection('recordings'))[0].name.split('/').pop();
const titleBox = () =>
  student.evaluate(() => {
    const pressable = document.querySelector('[data-testid="player-title"]');
    const win = pressable?.firstElementChild?.getBoundingClientRect();
    const text = [...(pressable?.querySelectorAll('*') ?? [])].find((el) => el.children.length === 0 && el.textContent.length > 20);
    const r = text?.getBoundingClientRect();
    return win && r ? { winLeft: win.left, winRight: win.right, left: r.left, right: r.right } : null;
  });
const ARABIC_TITLE = 'الدرس الأول: أحكام التجويد ومراجعة شاملة لمخارج الحروف وصفاتها مع أمثلة من سورة البقرة';
await patchField('recordings', recordingDocId, 'title', ARABIC_TITLE);
await student.waitForFunction((t) => document.querySelector('[data-testid="player-title"]')?.textContent?.includes(t), ARABIC_TITLE, { timeout: 15000 });
// Once its new width is measured and its slide has begun: it rests 1.6 s first.
await student.waitForFunction(
  () => [...(document.querySelector('[data-testid="player-title"]')?.querySelectorAll('*') ?? [])].some((el) => el.getAnimations().length > 0),
  null,
  { timeout: 15000 },
);
const atRest = await titleBox();
const cdp = await student.context().newCDPSession(student);
await cdp.send('Performance.enable');
const recalcs = async () => (await cdp.send('Performance.getMetrics')).metrics.find((m) => m.name === 'RecalcStyleCount').value;
const recalcsBefore = await recalcs();
await student.waitForTimeout(4000);
const recalcsDuring = (await recalcs()) - recalcsBefore;
const sliding = await titleBox();
check(
  'a long Arabic title rests on its beginning, and slides without the main thread',
  atRest !== null &&
    Math.abs(atRest.right - atRest.winRight) <= 2 &&
    atRest.left < atRest.winLeft - 20 &&
    sliding !== null &&
    Math.abs(sliding.right - atRest.right) > 20 &&
    recalcsDuring < 40,
  `rest ${JSON.stringify(atRest)}, after 4s ${JSON.stringify(sliding)}, ${recalcsDuring} style recalcs in 4s`,
);
await cdp.detach();
await patchField('recordings', recordingDocId, 'title', 'Session 1');
await student.waitForFunction(() => document.querySelector('[data-testid="player-title"]')?.textContent?.includes('Session 1'), null, { timeout: 15000 });

await tap(student, 'player-play');
const videoPlayed = await until(() => elapsedSeconds(student), (seconds) => seconds >= afterSwitch + 2);
check('the video plays', videoPlayed >= afterSwitch + 2, `${afterSwitch}s → ${videoPlayed}s`);
// The icon over the picture's corner: the picture fills the screen, and
// leaving it puts the picture back where it was.
await tap(student, 'player-fullscreen');
await student
  .waitForFunction(() => document.fullscreenElement?.tagName === 'VIDEO', null, { timeout: 15000 })
  .catch(() => {});
const full = await student.evaluate(() => document.fullscreenElement?.tagName ?? null);
await student.evaluate(() => document.exitFullscreen?.());
await student
  .waitForFunction(
    () => !document.fullscreenElement && !!document.querySelector('[data-testid="player-video"] video'),
    null,
    { timeout: 15000 },
  )
  .catch(() => {});
const back = await student.evaluate(
  () => !document.fullscreenElement && !!document.querySelector('[data-testid="player-video"] video'),
);
check('the full-screen icon fills the screen with the video, and it comes back', full === 'VIDEO' && back, `fullscreen ${full}, back ${back}`);
/*
 * LEAVING THE PLAYER DOES NOT STOP A VIDEO. Taken out of the page, the
 * element was paused by the browser, while the docked bar went on showing
 * it; an audio file, never in the page, played on.
 */
const videoBeforeLeaving = await elapsedSeconds(student);
await tap(student, 'tab-classes');
await student.getByTestId('mini-player').waitFor({ timeout: 15000 });
await student.waitForTimeout(3000);
const videoAway = await student.evaluate(() => {
  const v = document.querySelector('video');
  return v ? { paused: v.paused, inPage: document.body.contains(v) } : null;
});
await tap(student, 'mini-player-open');
await student.getByTestId('player-video').waitFor({ timeout: 15000 });
const videoBack = await elapsedSeconds(student);
check(
  'leaving the player while a video plays keeps it playing',
  videoAway?.paused === false && videoBack >= videoBeforeLeaving + 2,
  `${JSON.stringify(videoAway)}, ${videoBeforeLeaving}s → ${videoBack}s`,
);
await tap(student, `player-version-${audioItemId}`);
await student.waitForTimeout(2500);
const backOnAudio = await elapsedSeconds(student);
check(
  'switching back to the audio keeps the place, and the picture goes',
  Math.abs(backOnAudio - videoBack) <= 4 && (await student.getByTestId('player-video').count()) === 0,
  `${videoBack}s → ${backOnAudio}s`,
);
await tap(student, 'player-play'); // pause again
await student.waitForTimeout(1500);

/*
 * THE DOCKED NOW-PLAYING BAR — leaving the player must not stop the audio.
 *
 * This is the whole reason playback moved out of `PlayerScreen` into an app-wide
 * session, and no other check reaches it: the sweep photographs the bar but
 * never asserts the position kept moving, and the unit suite does not touch
 * playback at all. A two-hour lecture that stops because someone checked their
 * attendance record is the bug this proves is gone.
 */
await goHome(student, 0);
await tap(student, 'next-up-Session 1');
await student.getByTestId('player-play').waitFor({ timeout: 25000 });
await tap(student, 'player-play');
await student.waitForTimeout(2000);
const beforeLeaving = await elapsedSeconds(student);
await tap(student, 'tab-classes');
await student.getByTestId('mini-player').waitFor({ timeout: 15000 });
check(
  'leaving the player leaves the recording loaded, in a docked bar',
  await shows(student, 'mini-player'),
);
await student.waitForTimeout(4000);
await tap(student, 'mini-player-open');
await student.getByTestId('player-play').waitFor({ timeout: 15000 });
check('the docked bar reopens the player it belongs to', await shows(student, 'player-play'));
const afterReturning = await elapsedSeconds(student);
check(
  'the audio kept playing while the student was on another screen',
  afterReturning >= beforeLeaving + 2,
  `left at ${beforeLeaving}s, back at ${afterReturning}s`,
);
await tap(student, 'player-play'); // pause again
await student.waitForTimeout(1500);

/*
 * THE SCRUBBER BY KEYBOARD. It could not be reached by Tab, the arrow keys
 * did nothing, and it announced no position.
 */
const scrubber = student.getByTestId('player-scrubber').filter({ visible: true }).first();
const keyStart = await elapsedSeconds(student);
await scrubber.focus();
await student.keyboard.press('ArrowRight');
await student.keyboard.press('ArrowRight');
// Paused, and each press moves it five seconds: it stops where it lands.
await until(() => elapsedSeconds(student), (seconds) => seconds >= keyStart + 9);
const keyEnd = await elapsedSeconds(student);
const announced = await scrubber.evaluate((el) => ({
  tab: el.getAttribute('tabindex'),
  now: el.getAttribute('aria-valuenow'),
  text: el.getAttribute('aria-valuetext'),
}));
check(
  'the scrubber is reached by Tab, moved by the arrow keys, and says where it is',
  announced.tab === '0' && keyEnd >= keyStart + 9 && Math.abs(Number(announced.now) - keyEnd) <= 1 && / of /.test(announced.text ?? ''),
  JSON.stringify({ keyStart, keyEnd, announced }),
);

/*
 * THE NOTIFICATION'S ⏪ ⏩. A browser draws them in its media notification and
 * on the lock screen whether or not the page answers them, and answered by
 * nobody they spun and did nothing on a phone (v0.1.0) while pause worked. What
 * the OS calls is the handler the page gives the media session, so the suite
 * keeps every handler the page sets (installed before the next load) and calls
 * it as the notification would. Paused, so the moves are exact.
 */
await student.addInitScript(() => {
  window.__mediaActions = {};
  if (!('mediaSession' in navigator)) return;
  const real = navigator.mediaSession.setActionHandler.bind(navigator.mediaSession);
  navigator.mediaSession.setActionHandler = (action, handler) => {
    window.__mediaActions[action] = handler;
    return real(action, handler);
  };
});
await goHome(student, 0);
await tap(student, 'next-up-Session 1');
await student.getByTestId('player-play').waitFor({ timeout: 25000 });
await student.waitForTimeout(1500);
const remoteFrom = await elapsedSeconds(student);
await student.evaluate(() => window.__mediaActions.seekforward?.({ action: 'seekforward' }));
const remoteForward = await until(() => elapsedSeconds(student), (seconds) => seconds - remoteFrom === 30);
await student.evaluate(() => window.__mediaActions.seekbackward?.({ action: 'seekbackward' }));
const remoteBack = await until(() => elapsedSeconds(student), (seconds) => remoteForward - seconds === 15);
check(
  'the notification’s forward and back move the recording 30 seconds on and 15 back, as the app’s buttons do',
  remoteForward - remoteFrom === 30 && remoteForward - remoteBack === 15,
  `${remoteFrom}s → ${remoteForward}s → ${remoteBack}s`,
);

/*
 * SIGNING OUT ENDS THE SESSION, and this is the only place that says so.
 *
 * Playback is app-wide now, so nothing unmounts it: `signOut` has to stop the
 * audio and drop the signed-URL cache itself. Both are one line each, both are
 * silent when they are missing, and the failure — a foreground service still
 * streaming a lecture behind a sign-in screen, and a 12-hour URL bound to a
 * recording rather than an account waiting for whoever signs in next — is
 * exactly the shared-device case the function exists for.
 */
// The bar IS on screen before we sign out — the positive control, without which
// "no bar afterwards" is a sentence about a screen that never had one.
await tap(student, 'tab-classes');
await student.getByTestId('mini-player').waitFor({ timeout: 15000 });
/*
 * NOTHING OF THEIRS STAYS IN THE BROWSER. The next person at a shared computer
 * found a student's unsent answer and their grade's feedback in the Firestore
 * cache, and after an admin the whole student directory. With nothing left to
 * send, signing out clears the cache and starts the app again at its root.
 * Counted before as well, so a probe that finds nothing proves nothing.
 */
const cachedOfFatima = () =>
  student.evaluate(async () => {
    let found = 0;
    for (const { name } of await indexedDB.databases()) {
      if (!name?.startsWith('firestore/')) continue;
      const idb = await new Promise((res, rej) => {
        const r = indexedDB.open(name);
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
      for (const store of [...idb.objectStoreNames].filter((n) => n.startsWith('remoteDocuments'))) {
        const all = await new Promise((res) => {
          const r = idb.transaction(store).objectStore(store).getAll();
          r.onsuccess = () => res(r.result);
        });
        found += all.filter((v) => JSON.stringify(v).includes('fatima@example.com')).length;
      }
      idb.close();
    }
    return found;
  });
const cachedBefore = await cachedOfFatima();
await more(student, 'more-sign-out');
await student.waitForURL((u) => new URL(u).pathname === '/', { timeout: 20000 }).catch(() => {});
await student.getByTestId('signin-email').waitFor({ timeout: 20000 });
const cachedAfter = await cachedOfFatima();
check(
  'signing out leaves none of the student’s documents in the browser, and the address at the root',
  cachedBefore > 0 && cachedAfter === 0 && new URL(student.url()).pathname === '/',
  `${cachedBefore} cached before, ${cachedAfter} after, at ${new URL(student.url()).pathname}`,
);
await student.getByTestId('signin-email').fill('fatima@example.com');
await student.getByTestId('signin-password').fill('StudentPass123!');
await tap(student, 'signin-student');
check('signed out and in again, the rules are not asked again', (await firstOf(student, 'rules-agree', 'tab-classes')) === 'tab-classes');
// The TAB BAR, not a screen title: signing out sent the address back to the
// root, so signing back in lands on the first tab, not where they left off.
await student.getByTestId('tab-classes').waitFor({ timeout: 30000 });
await student.waitForTimeout(1500);
/*
 * SIGNING BACK IN IS WHAT DISCRIMINATES, not the sign-in screen itself.
 *
 * The signed-out branch renders a bare `SignInScreen` with no `Shell` in it, so
 * "no docked bar on the sign-in screen" is true whether or not the session was
 * ended. `playback.ts` holds its session at module scope, so a session left
 * running comes straight back with the bar, under the next person's account.
 * ON THE WEB THE PAGE STARTS AGAIN after a sign-out with nothing left to send,
 * which ends the session whatever `signOut` did; this check can no longer
 * fail there, and `signOut`'s own stop is what holds on a phone (no reload),
 * checked on the device.
 */
check(
  'signing out ends the playback session — nothing is playing for the next sign-in',
  (await student.getByTestId('mini-player').count()) === 0,
);

/*
 * SIGNING OUT CLEARS THE PLACES THIS DEVICE KEPT, so the next person at a
 * shared computer is shown nothing of where the last one was: the recording
 * opens at the start. The bookmark is the account's, and is offered.
 */
await goHome(student, 0);
await tap(student, 'next-up-Session 1');
await student.getByTestId('player-play').waitFor({ timeout: 25000 });
await student.waitForTimeout(2500);
const reopenedAt = await elapsedSeconds(student);
const offered = await student.getByTestId('player-go-bookmark').innerText().catch(() => '');
check(
  'after signing out the recording opens at the start, with the bookmark offered',
  reopenedAt <= 1 && offered.includes(`Go to bookmark (`),
  `opened at ${reopenedAt}s, "${offered}"`,
);
await tap(student, 'player-go-bookmark');
await student.waitForTimeout(2000);
const atBookmark = await elapsedSeconds(student);
check('Go to bookmark goes to the place bookmarked', Math.abs(atBookmark - bookmarkSec) <= 1, `${atBookmark}s, bookmarked ${bookmarkSec}s`);
await shot(student, '13-at-bookmark');

/*
 * AND A RELOAD RESUMES WHERE THIS DEVICE WAS: kept on the device every
 * second, it needs nothing from the server.
 */
await goHome(student, 0);
await tap(student, 'next-up-Session 1');
await student.getByTestId('player-play').waitFor({ timeout: 25000 });
const resumedAt = await until(() => elapsedSeconds(student), (seconds) => Math.abs(seconds - atBookmark) <= 2);
check(
  'playback RESUMES where this device left off after a reload',
  Math.abs(resumedAt - atBookmark) <= 2,
  `resumed at ${resumedAt}s, left at ${atBookmark}s`,
);
await shot(student, '13-resumed');

// ------------------------------------------------- completion on the home --
console.log('\nCompletion');
/*
 * A HURRIED DOUBLE TAP MEANS ONE MARK. Mark complete and Unmark swap places
 * under the finger, so two taps 120 ms apart at the right of either used to
 * hit both: the recording a student had just marked complete was left not
 * complete. Both directions, at the spot where the other control appears.
 */
const doubleTapRightOf = async (testId) => {
  const box = await student.getByTestId(testId).boundingBox();
  const x = box.x + box.width - 8;
  const y = box.y + box.height / 2;
  await student.mouse.click(x, y);
  await student.waitForTimeout(120);
  await student.mouse.click(x, y);
  await student.waitForTimeout(2000);
};
// In the order they were written: a collection reads back by random id.
const completionActions = async () =>
  (await readCollection('completionEvents'))
    .map((e) => ({ action: e.fields.action?.stringValue, at: Number(e.fields.at?.integerValue) }))
    .sort((a, b) => a.at - b.at)
    .map((e) => e.action);
// The never-played gate is already satisfied.
await doubleTapRightOf('mark-complete');
const completions = await readCollection('completions');
check(
  'a double tap on Mark complete leaves the recording complete, with one event',
  completions.length === 1 &&
    completions[0].fields.completed.booleanValue === true &&
    (await completionActions()).join() === 'complete' &&
    (await shows(student, 'mark-incomplete')),
  `${completions.length} completion(s), events ${(await completionActions()).join()}`,
);
await doubleTapRightOf('mark-incomplete');
check(
  'a double tap on Unmark leaves it not complete, with one more event',
  (await readCollection('completions'))[0].fields.completed.booleanValue === false &&
    (await completionActions()).join() === 'complete,uncomplete' &&
    (await shows(student, 'mark-complete')),
  `events ${(await completionActions()).join()}`,
);
await tap(student, 'mark-complete');
await student.getByTestId('mark-incomplete').waitFor({ timeout: 8000 });
check(
  'the player reflects completion and offers unmark',
  await shows(student, 'mark-incomplete'),
);

// Back to `task-`: once complete it leaves the hero (which only ever promotes
// something still to do) and joins the grouped list under Completed.
await goHome(student, 0);
await student.getByTestId('task-Session 1').waitFor({ timeout: 15000 });
/*
 * THE GROUP, not the word.
 *
 * `/Completed/` over the page text could only ever match the row's own chip:
 * the heading is `textTransform: 'uppercase'`, so it renders as COMPLETED and
 * the regex never saw it. The chip is present the moment the mark lands, so a
 * recording that stayed in "Due soon" — the regression this names — passed.
 * The group carries a testID for exactly this; asking whether the row is
 * INSIDE it is the actual claim.
 */
const completedGroup = student.getByTestId('group-done');
await completedGroup.waitFor({ timeout: 8000 });
check(
  'the student home moves the recording to Completed',
  await completedGroup.getByTestId('task-Session 1').isVisible(),
);
await shot(student, '14-home-completed');

// ---------------------------------------- the student's own attendance record --
// The class list holds each course in a DOCUMENT listener, because a student is
// granted `get` on their course and never `list` — the list-shaped subscription
// used on staff screens is denied here, and denial looks like an empty screen
// plus a console warning, not a crash. So the course NAME rendering is the
// assertion: it can only come from a document listener the rules allowed.
await tap(student, 'tab-classes');
await student.getByTestId('myclass-Hikam Foundations').waitFor({ timeout: 20000 });
// innerText returns RENDERED text, and SectionTitle uppercases via CSS — so this
// compares case-insensitively rather than against the source string.
const classesText = (await bodyText(student)).toLowerCase();
check(
  'a student sees their own classes — the course doc listener is permitted',
  classesText.includes('hikam foundations'),
);

await tap(student, 'myclass-Hikam Foundations');
await student.getByTestId('attendance-Session 1').waitFor({ timeout: 20000 });
/*
 * WAIT FOR THE LINE, not just for the row.
 *
 * The row is drawn from the student's attendance projection; the "completed"
 * half of it comes from a SECOND listener, on completions. Reading the body the
 * moment the row appears is a race against that second snapshot, and it is the
 * kind of race that passes on a fast day and fails on a slow one.
 */
await sawText(student, 'Recording required · completed', 20000);
const recordText = await bodyText(student);
// Their own mark, out of a session document they can never read: this can only
// have come from the attendanceRecords projection the trigger wrote.
check(
  "the student sees their own attendance mark for the session",
  /Excused/.test(recordText) && /Session 1/.test(recordText),
);
check(
  'an excused row says a recording was required and that it is done',
  /Recording required/.test(recordText) && /completed/i.test(recordText),
);
/*
 * THE PROMISE: "my record says I was excused from one session, and present at
 * none." A window regex cannot say that. `1[\s\S]{0,40}EXCUSED` matched the
 * PRESENT counter twenty characters upstream, so swapping two labels, or
 * counting every mark as present, left it green while the screen told an
 * excused student they had attended.
 *
 * Each counter is asserted against its own label instead — which is what the
 * student reads.
 */
const tally = async (label) =>
  (await student.getByTestId(`attendance-tally-${label}`).innerText()).trim();
check(
  'the tally counts the mark against the right label',
  (await tally('excused')) === '1' &&
    (await tally('present')) === '0' &&
    (await tally('absent')) === '0',
  `present ${await tally('present')} / absent ${await tally('absent')} / excused ${await tally('excused')}`,
);
await shot(student, '14b-attendance-record');

// ---------------------------------------- enrollment-onward accountability --
console.log('\nEnrollment-onward (no retroactive assignment)');
// A genuinely late student: enrolled AFTER Session 1's attendance was submitted,
// so they are not in its snapshot and get no obligation for it. This is the
// replacement for the old "catch-up" path — accountability is attendance-driven.
await goHome(admin, 0);
await tap(admin, 'tab-people');
await tap(admin, 'students-add');
await admin.getByTestId('student-name').fill('Bilal Khan');
await admin.getByTestId('student-email').fill('bilal@example.com');
await tap(admin, 'enrol-in-Hikam Foundations');
await tap(admin, 'student-create');
await admin.waitForTimeout(2500);
check(
  'a student enrolled after the snapshot is NOT assigned the past session',
  (await activeAssignments()).length === 1,
  `${(await activeAssignments()).length} active assignment(s)`,
);

await openHikam(admin);
await tap(admin, 'nav-sessions');
await tap(admin, 'session-open-Session 1');

// First mark him ABSENT — an unexcused miss. Under the excused-only policy that
// grants nothing at all, which is the whole change in one assertion: the same
// action that used to create an obligation now creates none.
await correctRegister(admin, 'Bilal Khan', 'Session 1', 'absent');
// The trigger reads the register after it is stored: time to do the wrong thing.
await admin.waitForTimeout(3000);
check(
  'marking the late student ABSENT grants them nothing',
  (await activeAssignments()).length === 1,
  `${(await activeAssignments()).length} active assignment(s)`,
);

// Now excuse him. Re-submitting reconciles via onSessionWritten, granting him
// the already-published recording — without disturbing Fatima's completion.
await correctRegister(admin, 'Bilal Khan', 'Session 1', 'excused');
const afterResubmit = await until(activeAssignments, (found) => found.length >= 2);
check(
  're-submitting attendance with the late student EXCUSED grants them (onSessionWritten)',
  afterResubmit.length === 2,
  `${afterResubmit.length} active assignment(s)`,
);
check(
  'Fatima\'s completion survived the reconcile',
  (await readCollection('completions')).length === 1,
);
await shot(admin, '15-resubmit');

// ------------------------------------------------ recording ledger + override --
console.log('\nRecording ledger, override');
await tap(admin, 'recording-ledger');
await admin.getByTestId('ledger-filter-all').waitFor({ timeout: 10000 });
await tap(admin, 'ledger-filter-all');
let ledgerText = await until(() => bodyText(admin), (text) => /Fatima Ahmed/.test(text) && /Bilal Khan/.test(text));
check(
  'the recording ledger lists the accountable roster (Fatima + Bilal, both absent)',
  /Fatima Ahmed/.test(ledgerText) && /Bilal Khan/.test(ledgerText),
);

// Override Bilal → complete, with a required reason.
await tap(admin, 'ledger-filter-notComplete');
await admin.getByTestId('override-open-Bilal Khan').waitFor({ timeout: 8000 });
await tap(admin, 'override-open-Bilal Khan');
await admin.getByTestId('override-reason-Bilal Khan').fill('Attended the class live');
await tap(admin, 'override-complete-Bilal Khan');
// POLL, do not sleep. This was a fixed 1800ms wait, which is a guess about how
// fast the machine is — and on 2026-08-28, straight after three suites had been
// hammering the box, the write had not landed and this read returned 0. The two
// checks below saw the override perfectly well, because they happen to read
// later; so it reported a failure in a feature that worked. Waiting for the
// thing you expect instead of for a duration is this repo's own rule, and it
// also makes the happy path faster than the old sleep.
const overrides = await until(() => readCollection('completionOverrides'), (docs) => docs.length > 0);
/*
 * AND IT NAMES THE STUDENT IT WAS MADE FOR.
 *
 * "I overrode Bilal's completion" is the whole of what this screen promises, and
 * not one assertion said Bilal: the document checks read `completed` and
 * `reason`, and every screen check was a regex over the whole page or the whole
 * CSV. Pass `rows[0].studentUid` instead of `r.studentUid` in the override
 * editor — the row-versus-list mix-up this screen has had before — and the
 * override lands on Fatima while all of them stay green, leaving Bilal chased
 * for a recording a staff member had already excused him from.
 *
 * The uid comes from the students directory rather than being restated, so the
 * check cannot drift from whoever the run actually created.
 */
const bilalUid = (await readCollection('students')).find(
  (d) => d.fields.email?.stringValue === 'bilal@example.com',
)?.name.split('/').pop();
check('the run knows which student it overrode', !!bilalUid);
check(
  'staff override writes a completionOverrides doc, for that student, with the reason',
  overrides.length === 1 &&
    overrides[0].fields.studentUid.stringValue === bilalUid &&
    overrides[0].fields.completed.booleanValue === true &&
    overrides[0].fields.reason.stringValue === 'Attended the class live',
  `${overrides.length} override(s) for ${overrides[0]?.fields.studentUid?.stringValue}`,
);

await tap(admin, 'ledger-filter-all');
await admin
  .getByTestId('ledger-row-Bilal Khan')
  .filter({ hasText: 'Completed (override)' })
  .waitFor({ timeout: 15000 })
  .catch(() => {});
ledgerText = await bodyText(admin);
check(
  'the overridden student now shows Completed (override) on the ledger',
  // Bound to the ROW, not to the page: the ledger lists a dozen students, and a
  // page-wide regex says only that somebody somewhere is overridden.
  await admin
    .getByTestId('ledger-row-Bilal Khan')
    .filter({ hasText: 'Completed (override)' })
    .isVisible()
    .catch(() => false),
  ledgerText.slice(0, 160),
);
await shot(admin, '16-recording-ledger');


/*
 * THE STUDENT'S SIDE OF THE OVERRIDE — the half nothing proved.
 *
 * Every assertion above is staff-facing: the ledger row, the CSV, the audit
 * entry. All of them passed for weeks while the student's own screens read
 * `completions` alone and knew nothing of the mark — so a student a teacher had
 * already settled still saw the recording outstanding, still sat under Due
 * soon, and still got the last-day reminder. The staff half of a promise is not
 * the promise. The promise is the student's: "my teacher settled this, and my
 * app says so."
 *
 * A SECOND SIGNED-IN STUDENT, not Fatima. Bilal is the one who was overridden,
 * and running this against the account that was not is how the ledger check
 * above came to be bound to the row rather than to the page.
 *
 * Their context is closed at the end: this student is disabled further down,
 * and a page left listening through that would log denials the run collects.
 */
const bilalOob = await (
  await fetch(`${AUTH}/emulator/v1/projects/${EMULATOR_PROJECT_ID}/oobCodes`)
).json();
const bilalReset = (bilalOob.oobCodes ?? []).filter((c) => c.email === 'bilal@example.com').pop();
const bilalRedeem = await fetch(
  `${AUTH}/identitytoolkit.googleapis.com/v1/accounts:resetPassword?key=fake-api-key`,
  {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ oobCode: bilalReset?.oobCode, newPassword: 'BilalPass123!' }),
  },
);
check('the overridden student can set their own password', bilalRedeem.status === 200);

const overridden = await newSession('overridden');
await overridden.getByTestId('signin-email').fill('bilal@example.com');
await overridden.getByTestId('signin-password').fill('BilalPass123!');
await tap(overridden, 'signin-student');
check('another student’s first sign-in meets the rules: they are each account’s', (await firstOf(overridden, 'rules-agree', 'tab-todo')) === 'rules-agree');
await agreeToRules(overridden, 'tab-todo');
await onToDo(overridden);
/*
 * THE GROUP, not the word — same reasoning as Fatima's completion above. The
 * claim is that the row sits under Completed, which is what the student reads;
 * a page-wide regex would match the heading and pass with the row still due.
 */
const overriddenDone = overridden.getByTestId('group-done');
await overriddenDone.waitFor({ timeout: 20000 });
check(
  "a teacher's mark moves the recording to Completed on the STUDENT's own home",
  await overriddenDone.getByTestId('task-Session 1').isVisible(),
);
// And the player says who settled it and why — a mark that is not theirs to undo.
await tap(overridden, 'task-Session 1');
await sawText(overridden, 'marked by your teacher', 20000);
const overriddenPlayer = await bodyText(overridden);
check(
  'the player attributes the mark to the teacher, gives the reason, and offers no Unmark',
  /marked by your teacher/.test(overriddenPlayer) &&
    /Attended the class live/.test(overriddenPlayer) &&
    (await overridden.getByText('Unmark', { exact: true }).count()) === 0,
  overriddenPlayer.slice(0, 200),
);
await shot(overridden, '16b-override-student');
await overridden.context().close();

// ------------------------------------------- the same ledger, as a MANAGER --
//
// THE ADMIN RUN ABOVE IS NOT EVIDENCE ABOUT THIS ONE. Every rule the ledger
// touches — assignments, completions, completionOverrides, listeningProgress —
// answers an admin from a zero-read arm that depends on no `resource.data`, and
// answers a manager by resolving get(/courses/$(resource.data.courseId)). Only
// the second cares what the query pins, so only the second can fail closed.
//
// It did. All four listeners were denied for every manager on every recording,
// because the queries filtered on `recordingId` alone; the sweep never noticed
// because a manager had never opened this screen. The rows below are the whole
// point: a denial renders as an EMPTY ledger, not an error, so asserting the
// roster is present is what distinguishes "allowed" from "silently refused" —
// and `listenerDenials` (asserted at the end of this file) catches the rest.
await goHome(mgr, 0);
await tap(mgr, 'tab-courses');
await tap(mgr, 'course-open-Hikam Foundations');
await tap(mgr, 'nav-sessions');
await tap(mgr, 'session-open-Session 1');
await tap(mgr, 'recording-ledger');
await mgr.getByTestId('ledger-filter-all').waitFor({ timeout: 10000 });
await tap(mgr, 'ledger-filter-all');
await mgr.waitForTimeout(1500);
const mgrLedger = await bodyText(mgr);
check(
  'a MANAGER sees the accountable roster on the recording ledger',
  /Fatima Ahmed/.test(mgrLedger) && /Bilal Khan/.test(mgrLedger),
);
check(
  'the manager ledger joins the override written by the admin',
  /Completed \(override\)/.test(mgrLedger),
);
check(
  'no live-data error is showing on the manager ledger',
  !/Live data error/.test(mgrLedger),
);
await shot(mgr, '16b-recording-ledger-manager');

// ------------------------------------------------------- giving a recording --
//
// A RECORDING GIVEN TO ONE STUDENT (docs/plans/GIVE-A-RECORDING.md): a
// session both students ATTENDED, so its recording is required of nobody;
// the manager gives it to Fatima, she plays it under Optional with nothing to
// mark, her listening reaches Progress, a colleague moves the date, a sheet a
// colleague changed underneath is refused and then saved on purpose, and a
// take back stops the audio while she is listening.
console.log('\nGiving a recording');
const todayG = todayInZone(INSTITUTE_TIMEZONE);
const seesText = (page, text) => sawText(page, text).then(() => true, () => false);
/** A date as the app writes it inside a sentence: hyphens that never break a line. */
const u = (date) => date.replace(/-/g, '\u2011');
await openHikam(admin);
await tap(admin, 'nav-sessions');
await tap(admin, 'sessions-add');
await admin.getByTestId('session-title').fill('Session G');
await tap(admin, 'session-create');
await admin.getByTestId('session-create').waitFor({ state: 'detached', timeout: 15000 });
await tap(admin, 'session-open-Session G');
// Everyone starts Present: submitted as it stands, nobody is excused.
await admin.getByTestId('att-submit').waitFor({ timeout: 15000 });
await tap(admin, 'att-submit');
await seesText(admin, 'Attendance submitted for');
const gChooser = admin.waitForEvent('filechooser');
await tap(admin, 'recording-upload');
await (await gChooser).setFiles(AUDIO_FIXTURE);
await tap(admin, 'upload-start');
await admin.getByTestId('recording-play').waitFor({ timeout: 90000 });
await tap(admin, 'upload-done');
await tap(admin, 'recording-published');
const gRecDoc = await until(
  () => readCollection('recordings'),
  (docs) => docs.some((d) => d.fields.title?.stringValue === 'Session G' && d.fields.status?.stringValue === 'published'),
);
const gRecId = gRecDoc.find((d) => d.fields.title?.stringValue === 'Session G')?.name.split('/').pop();
const giveeUid = (await readCollection('students')).find((d) => d.fields.email?.stringValue === 'fatima@example.com')?.name.split('/').pop();
await admin.waitForTimeout(2000);
check(
  'a session everyone attended grants its recording to nobody',
  (await activeAssignments()).every((a) => a.fields.recordingId?.stringValue !== gRecId),
);

// The manager gives it, from its Progress page. Slowed, so a second tap lands
// while the first is in flight; counted, so a second give would show.
await goHome(mgr, 0);
await tap(mgr, 'tab-courses');
await tap(mgr, 'course-open-Hikam Foundations');
await tap(mgr, 'nav-sessions');
await tap(mgr, 'session-open-Session G');
await tap(mgr, 'recording-ledger');
await seesText(mgr, 'Not given to anyone.');
const gCountsBefore = await mgr.getByTestId('ledger-counts').filter({ visible: true }).first().innerText().catch(() => '');
let givePosts = 0;
mgr.on('request', (r) => {
  if (r.method() === 'POST' && r.url().endsWith('/giveRecording')) givePosts += 1;
});
await mgr.route('**/giveRecording', async (route) => {
  await new Promise((resolve) => setTimeout(resolve, 1500));
  await route.continue().catch(() => undefined);
});
await tap(mgr, 'given-add');
await tap(mgr, 'give-pick-Fatima Ahmed');
const weekOut = addDays(todayG, 7);
// Two clicks in one frame: the gate is `useOneAtATime`, not the busy state a
// render later.
await mgr.getByTestId('give-submit').filter({ visible: true }).first().evaluate((el) => {
  el.click();
  el.click();
});
check(
  'giving says what happened, never that a message arrived',
  await seesText(mgr, `Given to Fatima Ahmed until ${u(weekOut)}. It is on their To do under Optional, with a message if their notifications are on.`),
);
await mgr.waitForTimeout(2000);
check('a double tap gives once', givePosts === 1, `${givePosts} call(s)`);
await mgr.unroute('**/giveRecording');
const gGivenDocs = await until(() => readCollection('givenRecordings'), (docs) => docs.length > 0);
const gGv = gGivenDocs[0]?.fields ?? {};
check(
  'the record names the student, the recording, its class and the date',
  gGivenDocs.length === 1 &&
    gGv.studentUid?.stringValue === giveeUid &&
    gGv.recordingId?.stringValue === gRecId &&
    gGv.openUntil?.stringValue === weekOut &&
    !!gGv.courseId?.stringValue,
);
await closeSheet(mgr);
check(
  'the row says until when it is open',
  /Open until/.test(await mgr.getByTestId('given-row-Fatima Ahmed').filter({ visible: true }).first().innerText()),
);
check(
  'giving changes no attendance and requires nothing',
  (await activeAssignments()).every((a) => a.fields.recordingId?.stringValue !== gRecId),
);

// The student: Optional, never Next up, nothing to mark, and it plays. The
// page is loaded afresh with two watchers: every media element the player
// makes, and any Mark complete ever put in the page.
await student.context().addInitScript(() => {
  window.__media = [];
  window.__marks = 0;
  const make = document.createElement.bind(document);
  document.createElement = function (tag, options) {
    const el = make(tag, options);
    if (/^(audio|video)$/i.test(String(tag))) window.__media.push(el);
    return el;
  };
  // Either face of the completion control: Mark complete, or the undo of one.
  const MARK = '[data-testid="mark-complete"], [data-testid="mark-incomplete"]';
  new MutationObserver((list) => {
    for (const m of list) {
      for (const n of m.addedNodes) {
        if (n.nodeType === 1 && (n.matches(MARK) || n.querySelector(MARK))) window.__marks += 1;
      }
      if (m.type === 'attributes' && m.target.matches?.(MARK)) window.__marks += 1;
    }
  }).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-testid'] });
});
await goHome(student, 0);
await student.getByTestId('optional-Session G').filter({ visible: true }).first().waitFor({ timeout: 25000 });
check(
  'a given recording is on To do under Optional, until its date',
  (await student.getByTestId('group-optional').filter({ visible: true }).first().innerText()).replace(/\u2011/g, '-').includes(`Open until ${weekOut}`),
);
check('and never as Next up', !(await shows(student, 'next-up-Session G')));
await tap(student, 'optional-Session G');
await student.getByTestId('player-play').waitFor({ timeout: 25000 });
check(
  'the player says it is optional, with nothing to mark',
  await seesText(student, 'This one is optional, so there is nothing to mark.'),
);
await tap(student, 'player-play');
const gPlaying = await until(
  () => student.evaluate(() => window.__media.some((m) => !m.paused && m.currentTime > 0)),
  Boolean,
  30000,
);
check('a student given a recording plays it', gPlaying);
const gHeard = await until(
  () => readCollection('listeningProgress'),
  (docs) => docs.some((d) => d.name.endsWith(`/${giveeUid}_${gRecId}`)),
  45000,
);
const gProgress = gHeard.find((d) => d.name.endsWith(`/${giveeUid}_${gRecId}`))?.fields ?? {};
check(
  'their listening is saved, under the recording’s class',
  gProgress.courseId?.stringValue === gGv.courseId?.stringValue && Number(gProgress.listenedMs?.integerValue ?? 0) > 0,
  JSON.stringify({ courseId: gProgress.courseId?.stringValue, listenedMs: gProgress.listenedMs?.integerValue }),
);
check('Mark complete never appeared for a given recording', (await student.evaluate(() => window.__marks)) === 0);

// Progress: their listening shows on their own row, with the reason, and the
// counts are as they were.
await mgr.reload();
await mgr.getByTestId('given-row-Fatima Ahmed').filter({ visible: true }).first().waitFor({ timeout: 20000 });
await tap(mgr, 'ledger-present');
// The row itself: the section's id is on its header, and its rows are drawn
// beside it, not inside.
const fatimaRow = mgr.getByTestId('listener-row-Fatima Ahmed').filter({ visible: true }).first();
await fatimaRow.waitFor({ timeout: 15000 });
const presentRow = (await fatimaRow.innerText()).replace(/\u2011/g, '-').replace(/\u00a0/g, ' ');
check(
  'their Present row shows their listening, with why they have it',
  new RegExp(`Fatima Ahmed\\s*\\n\\s*\\d+% listened · last \\d{4}-\\d{2}-\\d{2} · given until ${weekOut}`).test(presentRow),
  presentRow.replace(/\n+/g, ' | ').slice(0, 200),
);
check(
  'giving changes none of the counts',
  (await mgr.getByTestId('ledger-counts').filter({ visible: true }).first().innerText().catch(() => '')) === gCountsBefore,
);

// A colleague moves the date: any teacher of the class, whoever gave it.
await openHikam(admin);
await tap(admin, 'nav-sessions');
await tap(admin, 'session-open-Session G');
await tap(admin, 'recording-ledger');
const firstGivenAt = (await readCollection('givenRecordings'))[0]?.fields.givenAt?.integerValue;
await tap(admin, 'given-edit-Fatima Ahmed');
const tenOut = addDays(todayG, 10);
await admin.getByLabel('Open until').filter({ visible: true }).first().fill(tenOut);
await tap(admin, 'given-save-Fatima Ahmed');
check('a colleague moves the date', await seesText(admin, `Now open until ${u(tenOut)}.`));
const gMoved = (await until(() => readCollection('givenRecordings'), (docs) => docs[0]?.fields.openUntil?.stringValue === tenOut))[0]?.fields ?? {};
check('and the opening it moved stays the one it was', gMoved.givenAt?.integerValue === firstGivenAt);
// The same sheet, again: its own save is not "someone else".
const elevenOut = addDays(todayG, 11);
await admin.getByLabel('Open until').filter({ visible: true }).first().fill(elevenOut);
await tap(admin, 'given-save-Fatima Ahmed');
check(
  'a second save from the same sheet goes through, not blamed on someone else',
  (await seesText(admin, `Now open until ${u(elevenOut)}.`)) && !(await showsText(admin, 'Someone else changed')),
);
// Close, once something is saved: Cancel read as undoing it.
await admin.getByTestId('sheet-panel').filter({ visible: true }).getByRole('button', { name: 'Close' }).click();

// A sheet a colleague changed underneath: opened first, then the date moved
// out of band and shown on the row, then saved. Refused with what is there
// now, and saving again applies the date typed.
await tap(admin, 'given-edit-Fatima Ahmed');
const twelveOut = addDays(todayG, 12);
const fourteenOut = addDays(todayG, 14);
await patchField('givenRecordings', `${giveeUid}_${gRecId}`, 'openUntil', twelveOut);
// The row shows the colleague's date before the save, or the refusal below
// would be about a sheet that never saw anything change.
const rowSawTwelve = await until(
  () => admin.getByTestId('given-row-Fatima Ahmed').first().innerText().then((t) => t.replace(/\u2011/g, '-'), () => ''),
  (text) => text.includes(twelveOut),
);
check('the colleague’s date reaches the row under the open sheet', rowSawTwelve.includes(twelveOut), rowSawTwelve);
await admin.getByLabel('Open until').filter({ visible: true }).first().fill(fourteenOut);
await tap(admin, 'given-save-Fatima Ahmed');
check(
  'a save from a sheet a colleague changed is refused, saying what they set',
  await seesText(admin, `Someone else changed the date to ${u(twelveOut)} just now. Save again to use yours.`),
);
check('and nothing was overwritten', (await readCollection('givenRecordings'))[0]?.fields.openUntil?.stringValue === twelveOut);
await tap(admin, 'given-save-Fatima Ahmed');
check('saving again applies the date typed, on purpose', await seesText(admin, `Now open until ${u(fourteenOut)}.`));
await admin.getByTestId('sheet-panel').filter({ visible: true }).getByRole('button', { name: 'Close' }).click();

// CLOSING AT ONCE ASKS FIRST, and only then. Unpublish while Fatima can play
// it (given, and listening): asked, with the count; Cancel leaves it as it
// was. A register correction that takes Excused from Bilal, who can play it
// now: asked, naming him and nobody else (Fatima keeps it given); Cancel
// sends nothing.
await openHikam(admin);
await tap(admin, 'nav-sessions');
await tap(admin, 'session-open-Session G');
await tap(admin, 'recording-actions');
await tap(admin, 'recording-unpublished');
check(
  'Unpublish asks first while someone can play it, and says how many',
  await seesText(admin, 'Unpublish Session G? It closes now for 1 student who can play it.'),
);
await admin.getByTestId('recording-close-confirm').filter({ visible: true }).first().waitFor({ timeout: 5000 });
await admin.getByRole('button', { name: 'Cancel' }).filter({ visible: true }).first().click();
await admin.waitForTimeout(1500);
check(
  'Cancel leaves it published, and her playing',
  (await readCollection('recordings')).some((d) => d.name.endsWith(`/${gRecId}`) && d.fields.status?.stringValue === 'published') &&
    (await student.evaluate(() => window.__media.some((m) => !m.paused))),
);
await tap(admin, 'att-Bilal Khan-excused');
await tap(admin, 'att-submit');
await until(() => attendanceOf('Bilal Khan', 'Session G'), (mark) => mark === 'excused');
check('a correction that closes nothing asks nothing', !(await shows(admin, 'att-submit-confirm')));
await tap(admin, 'att-Bilal Khan-present');
await tap(admin, 'att-submit');
check(
  'a correction that takes Excused from someone who can play it asks, naming only them',
  await seesText(admin, 'Submit? Session G closes now for Bilal Khan.'),
);
// A colleague submits underneath the open confirm: it closes, since the marks
// it would send are cleared, rather than sending a register nobody looked at.
const gSessionId = (await readCollection('sessions')).find((d) => d.fields.title?.stringValue === 'Session G')?.name.split('/').pop();
await patchField('sessions', gSessionId, 'attendanceSubmittedAt', String(Date.now()), 'integerValue');
check(
  'a colleague’s submit closes the confirm under it',
  await until(() => shows(admin, 'att-submit-confirm').then((open) => !open), Boolean, 15000),
);
await tap(admin, 'att-Bilal Khan-present');
await tap(admin, 'att-submit');
await admin.getByTestId('att-submit-confirm').filter({ visible: true }).first().waitFor({ timeout: 10000 });
await admin.getByRole('button', { name: 'Cancel' }).filter({ visible: true }).first().click();
await admin.waitForTimeout(1500);
check('Cancel sends nothing', (await attendanceOf('Bilal Khan', 'Session G')) === 'excused');
await tap(admin, 'att-submit');
await tap(admin, 'att-submit-confirm');
check('and confirming submits it', (await until(() => attendanceOf('Bilal Khan', 'Session G'), (mark) => mark === 'present')) === 'present');
await tap(admin, 'recording-ledger');

// Take back while she listens: the audio stops at once.
check(
  'before the take back, the recording is playing (a control for the check after it)',
  await student.evaluate(() => window.__media.some((m) => !m.paused)),
);
await tap(admin, 'given-edit-Fatima Ahmed');
await tap(admin, 'given-takeback-Fatima Ahmed');
check('take back asks first', await seesText(admin, 'Take back from Fatima Ahmed? If they are listening, it stops.'));
await tap(admin, 'given-takeback-confirm-Fatima Ahmed');
const gStopped = await until(
  () =>
    student.evaluate(() =>
      window.__media.every((m) => m.paused && !m.getAttribute('src') && m.networkState === 0),
    ),
  Boolean,
  15000,
);
check('taking it back stops the audio at once', gStopped);
check('and the record is gone', (await until(() => readCollection('givenRecordings'), (docs) => docs.length === 0)).length === 0);
await goHome(student, 0);
await onToDo(student);
// To do draws its groups only once what was given has been read, so a
// group drawn is the proof that the absence below is an answer.
await student.locator('[data-testid^="group-"]').filter({ visible: true }).first().waitFor({ timeout: 20000 });
check('and it is off their To do', !(await shows(student, 'optional-Session G')));
await shot(mgr, '16c-given-to');

/** Give it to Fatima again from the open Progress page, and wait for the record. */
const giveAgain = async () => {
  await tap(admin, 'given-add');
  await tap(admin, 'give-pick-Fatima Ahmed');
  await tap(admin, 'give-submit');
  await sawText(admin, 'Given to Fatima Ahmed until');
  await closeSheet(admin);
  await until(() => readCollection('givenRecordings'), (docs) => docs.length === 1);
};
const playGiven = async () => {
  await goHome(student, 0);
  await tap(student, 'optional-Session G');
  await tap(student, 'player-play');
  return until(() => student.evaluate(() => window.__media.some((m) => !m.paused && m.currentTime > 0)), Boolean, 30000);
};
const takeItBack = async () => {
  await tap(admin, 'given-edit-Fatima Ahmed');
  await tap(admin, 'given-takeback-Fatima Ahmed');
  await tap(admin, 'given-takeback-confirm-Fatima Ahmed');
};
const silent = () =>
  until(() => student.evaluate(() => window.__media.every((m) => m.paused && !m.getAttribute('src'))), Boolean, 15000);

// A GIVE STILL ON ITS WAY WHEN THE LIST IS CLOSED leaves nothing on the next
// opening: its result line used to appear there, about a give nobody saw.
await admin.route('**/giveRecording', async (route) => {
  await new Promise((resolve) => setTimeout(resolve, 1500));
  await route.continue().catch(() => undefined);
});
await tap(admin, 'given-add');
await tap(admin, 'give-pick-Fatima Ahmed');
await tap(admin, 'give-submit');
await closeSheet(admin);
await admin.waitForTimeout(2500);
await admin.unroute('**/giveRecording');
await tap(admin, 'given-add');
await admin.getByTestId('give-submit').filter({ visible: true }).first().waitFor({ timeout: 10000 });
check('a give on its way when the list closed leaves nothing on the next opening', !(await showsText(admin, 'Given to Fatima Ahmed until')));
await closeSheet(admin);
await until(() => readCollection('givenRecordings'), (docs) => docs.length === 1);

// THE DOCKED BAR GUARDS IT TOO: playing, she leaves the player; a take back
// stops it there, with no player on screen.
check('control: it plays again', await playGiven());
await tap(student, 'tab-classes');
await student.getByTestId('mini-player').filter({ visible: true }).first().waitFor({ timeout: 10000 });
check('it plays on behind the docked bar', await student.evaluate(() => window.__media.some((m) => !m.paused)));
await takeItBack();
check('taking it back stops it in the docked bar', await silent());
check('and the bar goes', await until(() => shows(student, 'mini-player').then((v) => !v), Boolean, 10000));

// AND BEHIND ANOTHER RECORDING'S PLAYER, where no bar is drawn: she opens a
// link to a recording she cannot read while the given one plays, the way an
// open tab follows a tapped notification.
await giveAgain();
check('control: it plays once more', await playGiven());
await student.evaluate(() =>
  navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: { type: 'push-open', data: { path: 'play/no-such-recording' } } })),
);
await student.waitForTimeout(2000);
check('it plays on behind another recording’s player', await student.evaluate(() => window.__media.some((m) => !m.paused)));
await takeItBack();
check('taking it back stops it behind another recording’s player', await silent());

// TO DO READS ITS ROWS AGAIN ON RETURN: archived, the row goes when she
// comes back to To do; published again, it returns. Archived, not
// unpublished: an unpublished recording goes back to Draft before it can be
// published, and Archive closes it to students the same way.
await giveAgain();
await goHome(student, 0);
await student.getByTestId('optional-Session G').filter({ visible: true }).first().waitFor({ timeout: 20000 });
await openHikam(admin);
await tap(admin, 'nav-sessions');
await tap(admin, 'session-open-Session G');
await tap(admin, 'recording-actions');
await tap(admin, 'recording-archived');
await tap(admin, 'recording-close-confirm');
await until(() => readCollection('recordings'), (docs) => docs.some((d) => d.name.endsWith(`/${gRecId}`) && d.fields.status?.stringValue === 'archived'));
await tap(student, 'tab-classes');
await tap(student, 'tab-todo');
check('archived, the row is gone on returning to To do', await until(() => shows(student, 'optional-Session G').then((v) => !v), Boolean, 15000));
await tap(admin, 'recording-published');
await until(() => readCollection('recordings'), (docs) => docs.some((d) => d.name.endsWith(`/${gRecId}`) && d.fields.status?.stringValue === 'published'));
await tap(student, 'tab-classes');
await tap(student, 'tab-todo');
check('published again, it is back', await until(() => shows(student, 'optional-Session G'), Boolean, 15000));

// LEAVING THE CLASS CLOSES IT, and coming back opens it again while its date
// is good: the player, the docked bar and To do read her enrolment, as the
// server does. Through the roster, as staff remove a student.
check('control: it plays before she leaves the class', await playGiven());
await openHikam(admin);
await tap(admin, 'roster-remove-fatima@example.com');
await tap(admin, 'roster-remove-confirm-fatima@example.com');
check('leaving the class stops it at once', await silent());
await tap(student, 'tab-todo');
check('and it leaves her To do', await until(() => shows(student, 'optional-Session G').then((v) => !v), Boolean, 15000));
// The remove still has her grants to switch off after it answers, and the
// page runs one action at a time.
await admin.waitForTimeout(2500);
await tap(admin, 'roster-add');
await tap(admin, 'enrol-fatima@example.com');
await admin.getByTestId('enrol-fatima@example.com').waitFor({ state: 'detached', timeout: 20000 }).catch(() => {});
await closeSheet(admin);
check('enrolled again, it is back on her To do', await until(() => shows(student, 'optional-Session G'), Boolean, 20000));
await openHikam(admin);
await tap(admin, 'nav-sessions');
await tap(admin, 'session-open-Session G');
await tap(admin, 'recording-ledger');
await takeItBack();
await until(() => readCollection('givenRecordings'), (docs) => docs.length === 0);
// Leave the class as the rest of the run counts it: Session G gone again,
// through the app, as an admin removes a session and its recording. The
// manager leaves its Progress page first: a manager's read of a recording
// goes through its class, which a deleted recording no longer names, so a
// listener left on it would be refused.
await goHome(mgr, 0);
await openHikam(admin);
await tap(admin, 'nav-sessions');
await tap(admin, 'session-open-Session G');
await tap(admin, 'recording-actions');
await tap(admin, 'recording-unpublished');
await until(() => readCollection('recordings'), (docs) => docs.some((d) => d.name.endsWith(`/${gRecId}`) && d.fields.status?.stringValue === 'unpublished'));
check('with nobody able to play it, Unpublish runs without asking', !(await shows(admin, 'recording-close-confirm')));
await tap(admin, 'recording-actions');
await tap(admin, 'recording-delete');
await tap(admin, 'recording-delete-confirm');
await until(() => readCollection('recordings'), (docs) => !docs.some((d) => d.name.endsWith(`/${gRecId}`)), 30000);
// It had attendance, so it is not empty yet: the register is cleared first.
await tap(admin, 'session-edit');
await admin.getByTestId('session-save').waitFor({ timeout: 10000 });
check('a session with attendance offers no Delete', !(await shows(admin, 'session-delete')));
await tap(admin, 'session-cancel');
// A colleague submits underneath Clear's open confirm: it closes, never
// clearing the unseen correction with the timestamp it was opened on.
await tap(admin, 'att-clear');
await admin.getByTestId('att-clear-confirm').filter({ visible: true }).first().waitFor({ timeout: 10000 });
await patchField('sessions', gSessionId, 'attendanceSubmittedAt', String(Date.now()), 'integerValue');
check(
  'a colleague’s submit closes the clear confirm under it',
  await until(() => shows(admin, 'att-clear-confirm').then((open) => !open), Boolean, 15000),
);
await tap(admin, 'att-clear');
await tap(admin, 'att-clear-confirm');
await until(() => readCollection('sessions'), (docs) => docs.some((d) => d.fields.title?.stringValue === 'Session G' && 'nullValue' in (d.fields.attendanceSubmittedAt ?? {})), 30000);
await tap(admin, 'session-edit');
await tap(admin, 'session-delete');
await tap(admin, 'session-delete-confirm');
const gGone = await until(() => readCollection('sessions'), (docs) => !docs.some((d) => d.fields.title?.stringValue === 'Session G'), 30000);
check('Session G and its recording are removed again', !gGone.some((d) => d.fields.title?.stringValue === 'Session G'));

// ------------------------------------------ a class's link and its handouts --
console.log('\nJoin link, handouts and an import');
const JOIN = 'https://us02web.zoom.us/j/81234567890?pwd=e2e';
await goHome(mgr, 0);
await tap(mgr, 'tab-courses');
await tap(mgr, 'course-open-Hikam Foundations');
await tap(mgr, 'join-link-add');
await mgr.getByTestId('join-link').fill(JOIN);
await tap(mgr, 'join-link-save');
await mgr.getByTestId('join-link-copy').waitFor({ timeout: 20000 });
await goHome(student);
await tap(student, 'tab-classes');
await tap(student, 'myclass-Hikam Foundations');
await student.getByTestId('join-class').waitFor({ timeout: 20000 });
// What opens is what the teacher typed: the page a student would land on.
await student.evaluate(() => { window.open = (url) => { window.openedUrl = String(url); return null; }; });
await tap(student, 'join-class');
check('a student’s Join class opens the link their teacher added', (await student.evaluate(() => window.openedUrl)) === JOIN);

await tap(mgr, 'nav-handouts');
await tap(mgr, 'handout-new');
await mgr.getByTestId('handout-title').fill('Week 1 notes');
const handoutFile = mgr.waitForEvent('filechooser');
await tap(mgr, 'attachments-add-handout');
await (await handoutFile).setFiles({ name: 'Notes.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF') });
await mgr.getByText('Notes.pdf').first().waitFor({ timeout: 30000 });
await tap(mgr, 'handout-save');
await until(() => readCollection('handouts'), (docs) => docs.length === 1, 30000);
await tap(student, 'class-tab-handouts');
await tap(student, 'handout-Week 1 notes');
await student.getByTestId('attachment-open-Notes.pdf').waitFor({ timeout: 20000 });
check('a student opens the handout their teacher posted, and finds its file', (await screenTitle(student)) === 'Week 1 notes');

// An import, by the teacher: a billing address beside the student's, a name in
// capitals, an address twice, a row with no address, and an account that is
// already there under another name.
const IMPORTED = 'maryam.import@example.com';
await goHome(mgr, 0);
await tap(mgr, 'tab-people');
await tap(mgr, 'students-import');
const sheetChooser = mgr.waitForEvent('filechooser');
await tap(mgr, 'import-choose');
await (await sheetChooser).setFiles({
  name: 'sign-ups.xlsx',
  mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  buffer: Buffer.from(
    buildXlsx({
      sheets: [
        {
          name: 'Sign-ups',
          rows: [
            ['Order', 'Billing email', 'Full name', 'Student email'],
            [1, 'payer@example.com', 'MARYAM IMPORT', IMPORTED],
            [2, 'payer@example.com', 'Fatima Renamed', 'fatima@example.com'],
            [3, 'payer@example.com', 'Maryam Import', IMPORTED],
            [4, 'payer@example.com', 'No Address', ''],
          ].map((row) => row.map((v) => ({ v }))),
        },
      ],
    }),
  ),
});
await mgr.getByTestId('import-row-2').waitFor({ timeout: 20000 });
// The guess takes the first address column, the payer's; staff choose the student's.
await mgr.getByTestId('import-email-column').selectOption({ label: 'Student email' });
await until(() => mgr.getByTestId('import-email-2').inputValue(), (v) => v === IMPORTED, 10000).catch(() => {});
check('choosing the address column reads the student’s, not the payer’s', (await mgr.getByTestId('import-email-2').inputValue()) === IMPORTED);
check('a row with no address says so', await shows(mgr, 'import-problem-5'));
await mgr.getByTestId('import-name-2').fill('Maryam Import');
await tap(mgr, 'import-check');
await mgr.getByTestId('import-rename-fatima@example.com').waitFor({ timeout: 20000 });
const beforeImport = await readCollection('students');
check('checking creates nobody', !beforeImport.some((d) => d.fields.email?.stringValue === IMPORTED));
await tap(mgr, 'import-keep-fatima@example.com');
await tap(mgr, 'enrol-in-Hikam Foundations');
await mgr.getByTestId('enrolling-in-Hikam Foundations').waitFor({ timeout: 10000 });
// The course is archived as the import starts. The server refuses it, and the
// form's list loses the course; Try again must ask for the same import and be
// refused again, never make the accounts and enrol nobody.
const importHikam = (await readCollection('courses')).find((d) => d.fields.name.stringValue === 'Hikam Foundations').name.split('/').pop();
const askedFor = [];
await mgr.route('**/importStudents', async (route) => {
  if (route.request().method() === 'POST') {
    askedFor.push(route.request().postDataJSON().data.courseIds);
    if (askedFor.length === 1) await patchField('courses', importHikam, 'effectiveActive', false, 'booleanValue');
  }
  return route.continue();
});
await tap(mgr, 'import-start');
await mgr.getByTestId('import-resume').waitFor({ timeout: 30000 });
await mgr.waitForTimeout(2000);
await tap(mgr, 'import-resume');
await until(async () => askedFor.length, (n) => n === 2, 20000).catch(() => {});
await mgr.getByTestId('import-resume').waitFor({ timeout: 30000 }).catch(() => {});
check('Try again repeats the import as it was asked for, and makes nobody without the course',
  askedFor.length === 2 && askedFor.every((ids) => ids.length === 1 && ids[0] === importHikam) &&
    !(await readCollection('students')).some((d) => d.fields.email?.stringValue === IMPORTED),
  JSON.stringify(askedFor));
await patchField('courses', importHikam, 'effectiveActive', true, 'booleanValue');
await mgr.unroute('**/importStudents');
// A run that did some of it, then a Try again that fails at once (still
// offline): what the first run did stays on the page until another answers.
let resumes = 0;
await mgr.route('**/importStudents', async (route) => {
  if (route.request().method() !== 'POST') return route.continue();
  resumes += 1;
  if (resumes === 2) return route.abort('internetdisconnected');
  const row = (email, over) => ({ email, created: false, renamed: false, enrolled: [], emailSent: null, problem: null, ...over });
  // The first run makes the account and its email fails; the third, finding
  // the account, reports neither, as the server does.
  const imported = resumes === 1 ? row(IMPORTED, { created: true, enrolled: [importHikam], emailSent: false }) : row(IMPORTED, {});
  return route.fulfill({
    status: 200,
    headers: { 'access-control-allow-origin': '*' },
    contentType: 'application/json',
    body: JSON.stringify({ result: { results: [imported, row('fatima@example.com', { problem: 'Something went wrong.' })] } }),
  });
});
await tap(mgr, 'import-resume');
await until(() => mgr.getByTestId('import-created').textContent().catch(() => ''), (t) => t.startsWith('1 new'), 20000).catch(() => {});
await tap(mgr, 'import-resume');
await until(async () => resumes, (n) => n === 2, 20000).catch(() => {});
await mgr.getByTestId('import-resume').waitFor({ timeout: 20000 }).catch(() => {});
check('a Try again that fails at once leaves the summary of what was done',
  resumes === 2 && ((await mgr.getByTestId('import-created').textContent().catch(() => '')) ?? '').startsWith('1 new'));
await tap(mgr, 'import-resume');
await until(async () => resumes, (n) => n === 3, 20000).catch(() => {});
await mgr.getByTestId('import-resume').waitFor({ timeout: 20000 }).catch(() => {});
check('…and one that answers still names the account it made and the email that did not go',
  resumes === 3 &&
    ((await mgr.getByTestId('import-created').textContent().catch(() => '')) ?? '').startsWith('1 new') &&
    (await mgr.getByText(`The set-password email did not go to ${IMPORTED}`, { exact: false }).count()) === 1);
await mgr.unroute('**/importStudents');
// Changed instead: the accounts are checked again, the choice is still there.
await tap(mgr, 'import-change');
await mgr.getByTestId('enrolling-in-Hikam Foundations').waitFor({ timeout: 20000 });
await tap(mgr, 'import-keep-fatima@example.com');
// A slow answer, as ten accounts and their emails are: the page says it is
// working while it waits, and claims nothing done before anything is.
let releaseImport;
const importHeld = new Promise((r) => (releaseImport = r));
await mgr.route('**/importStudents', async (route) => {
  await importHeld;
  return route.continue();
});
await tap(mgr, 'import-start');
const working = await mgr.getByTestId('import-working').waitFor({ timeout: 15000 }).then(() => true, () => false);
await shot(mgr, '15a-import-working');
check('an import says it is working until the server answers, and claims nothing made before then',
  working && (await mgr.getByTestId('import-created').count()) === 0);
releaseImport();
await mgr.getByTestId('import-done').waitFor({ timeout: 60000 });
await mgr.unroute('**/importStudents');
check('…and stops saying so once it has finished', (await mgr.getByTestId('import-working').count()) === 0);
const imported = (await readCollection('students')).filter((d) => d.fields.email?.stringValue === IMPORTED);
check('the import makes one account, under the name as it was corrected',
  imported.length === 1 && imported[0].fields.displayName.stringValue === 'Maryam Import');
check('…keeps the name they were told to keep',
  (await readCollection('students')).some((d) => d.fields.email?.stringValue === 'fatima@example.com' && d.fields.displayName.stringValue !== 'Fatima Renamed'));
const importedUid = imported[0]?.name.split('/').pop();
check('…and enrols the new student in the course chosen',
  (await readCollection('enrollments')).some((d) => d.fields.studentUid?.stringValue === importedUid && d.fields.active?.booleanValue));
await shot(mgr, '15b-import-done');
// Out of the class again, so the rosters counted below are the ones they name.
await openHikam(admin);
await tap(admin, `roster-remove-${IMPORTED}`);
await tap(admin, `roster-remove-confirm-${IMPORTED}`);
await admin.getByTestId(`roster-remove-${IMPORTED}`).waitFor({ state: 'detached', timeout: 20000 });

// Add a student with a course ticked, then have that course archived away:
// the form must say it has left the list, even when it was the only course there.
await goHome(mgr, 0);
await tap(mgr, 'tab-people');
await tap(mgr, 'students-add');
await mgr.getByTestId('enrol-in-Hikam Foundations').waitFor({ timeout: 20000 });
await tap(mgr, 'enrol-in-Hikam Foundations');
await patchField('courses', importHikam, 'effectiveActive', false, 'booleanValue');
await sawText(mgr, 'A course you ticked has left the list: it was archived.');
check(
  'a course archived under an open add form says it has left the list, even when it was the only one',
  await showsText(mgr, 'A course you ticked has left the list: it was archived.'),
);
await patchField('courses', importHikam, 'effectiveActive', true, 'booleanValue');
await mgr.getByText('Cancel', { exact: true }).filter({ visible: true }).first().click();
await mgr.waitForTimeout(800);

// ------------------------------------------------------- attendance report --
console.log('\nAttendance report');
await openHikam(admin);
await tap(admin, 'nav-attendance');
// Defaults to the "By session" view; the two cuts are a toggle, not stacked.
await admin.getByTestId('attendance-tab-sessions').waitFor({ timeout: 10000 });
const sessionsView = await until(
  () => bodyText(admin),
  (text) => /Session 1/.test(text) && /1 of 1 sessions taken/.test(text),
);
check(
  'the by-session view shows the session and the taken state',
  /Session 1/.test(sessionsView) && /1 of 1 sessions taken/.test(sessionsView),
);
await shot(admin, '17-attendance-by-session');

// Toggle to the by-student cut; the screen updates in place.
await tap(admin, 'attendance-tab-students');
await admin.locator('[data-testid^="attendance-student-"]').first().waitFor({ timeout: 10000 });
await admin.waitForTimeout(800);
const studentsView = await bodyText(admin);
check(
  'toggling to by-student shows required recordings (Bilal caught up via override)',
  /Bilal Khan/.test(studentsView) && /Required recordings/.test(studentsView),
);
check(
  'the toggle swaps the view: session cards are gone, student cards are present',
  (await admin.locator('[data-testid^="attendance-session-"]').filter({ visible: true }).count()) === 0 &&
    (await admin.locator('[data-testid^="attendance-student-"]').filter({ visible: true }).count()) > 0,
);
await shot(admin, '17-attendance-by-student');

// Both cuts of the report drill down, and land on the row that was tapped —
// a report you cannot click through from is a dead end.
// NOT the first card. The list is sorted by name, so a drill-down that always
// opened the first student would pass a check that reads the first card's
// name; the last one is the one a wrong index cannot produce by accident.
const stuCard = admin
  .locator('[data-testid^="attendance-student-"]')
  .filter({ visible: true })
  .last();
const stuName = (await stuCard.innerText()).split('\n')[0].trim();
await stuCard.click();
// WAIT FOR SOMETHING ONLY THE DESTINATION HAS. The report page already
// carries every student's name and the words "required recordings", so a
// body-text check after a fixed wait passed when the tap did nothing.
await admin.getByTestId('student-ledger-profile').waitFor({ timeout: 10000 });
check(
  'a by-student card opens THAT student’s listening progress',
  (await screenTitle(admin)) === stuName,
  stuName,
);

await openHikam(admin);
await tap(admin, 'nav-attendance');
await admin.getByTestId('attendance-tab-sessions').waitFor({ timeout: 10000 });
const sesCard = admin
  .locator('[data-testid^="attendance-session-"]')
  .filter({ visible: true })
  .first();
const sesName = (await sesCard.innerText()).split('\n')[0].trim();
await sesCard.click();
// Same again: the register's own controls exist on the session page alone.
await admin.getByTestId('att-submit').waitFor({ timeout: 10000 });
check(
  'a by-session card opens THAT session',
  (await screenTitle(admin)) === sesName,
  sesName,
);

// The override is in the audit trail with its reason.
await openHikam(admin);
await tap(admin, 'nav-audit');
const auditText = await until(
  () => bodyText(admin),
  (text) => /Overrode completion/.test(text) && /Attended the class live/.test(text),
);
check(
  'the course audit view shows the override with its reason',
  /Overrode completion/.test(auditText) && /Attended the class live/.test(auditText),
);
await shot(admin, '18-audit');

// The institute-wide view names each entry's class, with its term since a
// class name recurs from term to term, and prints no id of any kind: every
// entry here was written by a real callable, which names what it touched.
await goHome(admin, 0);
await tap(admin, 'tab-more');
await tap(admin, 'more-audit');
await admin.getByTestId('audit-list').waitFor({ timeout: 15000 });
await admin.getByText('Class: Hikam Foundations · Autumn 2026').first().waitFor({ timeout: 15000 }).catch(() => {});
const wideAudit = await bodyText(admin);
check(
  'the institute-wide audit names each class and its term, and prints no id',
  wideAudit.includes('Class: Hikam Foundations · Autumn 2026') && !/[A-Za-z]+(Id|Uid)=/.test(wideAudit) && !/no longer in the app/.test(wideAudit),
  wideAudit.split('\n').filter((l) => /(Id|Uid)=|no longer in the app/.test(l)).slice(0, 6).join(' | '),
);

// -------------------------------------------------------------- assignments --
/*
 * One assignment, the whole way round: a teacher posts it with a worksheet, the
 * student hands in a note and a photographed page, takes it back and hands in
 * again, the teacher grades it, and the grade reaches the student only when it
 * is returned. Every promise here is the student's or the teacher's, read off
 * their own screen; the records are read only to show what the screen did not.
 */
console.log('\nAssignments');
const CW = 'Hikma reflection';
const WORKSHEET = 'Hikma worksheet.pdf';
const PAGE = 'Page 1.png';
await openHikam(admin);
await tap(admin, 'nav-coursework');
/*
 * The editor is its own chunk, and a deploy replaces it: a tab opened before
 * the deploy asks for a file that is gone and gets the app's HTML back.
 * Served exactly that, once, the form must still open with its editor — by
 * reloading the page, once, and not by failing or looping.
 */
let staleServed = 0;
// app-kit's editor entry, loaded on demand by LazyRichEditor.web.tsx.
const editorChunk = /rich-text\/ui\/editor/;
await admin.route(editorChunk, async (route) => {
  if (staleServed++ > 0) return route.continue();
  const html = await (await fetch(WEB)).text();
  return route.fulfill({ status: 200, contentType: 'text/html', body: html });
});
let loads = 0;
const countLoad = () => loads++;
admin.on('load', countLoad);
await tap(admin, 'coursework-new');
await admin.getByTestId('coursework-instructions').waitFor({ timeout: 45000 });
admin.off('load', countLoad);
await admin.unroute(editorChunk);
check(
  'a stale editor chunk costs one reload, and the form opens with its editor',
  staleServed >= 2 && loads === 1,
  `chunk requests ${staleServed}, page loads ${loads}`,
);
/*
 * LEAVING WITH UNSAVED CHANGES ASKS. A title typed, then the browser's Back:
 * the form stays, words and all, until the teacher says to discard — and
 * Discard leaves without creating anything.
 */
const ABANDONED = 'Typed then left';
await admin.getByTestId('coursework-title').fill(ABANDONED);
await admin.goBack();
await admin.getByTestId('leave-confirm').waitFor({ timeout: 10000 });
const typedStill = async () =>
  (await admin.getByTestId('coursework-title').filter({ visible: true }).first().inputValue().catch(() => '')) === ABANDONED;
check('Back on a form with unsaved changes asks first, and the form stays', await typedStill());
await tap(admin, 'leave-stay');
await admin.getByTestId('leave-confirm').waitFor({ state: 'detached', timeout: 10000 });
// The address comes back with the form: a refresh would otherwise land on
// the list, and the next Back would go one page too far.
const addressBack = await admin.waitForURL(/\/assignments\/edit/, { timeout: 10000 }).then(() => true, () => false);
check('Keep editing keeps the form, what was typed, and its address', (await typedStill()) && addressBack, admin.url());
/*
 * THE PARENT LINK ASKS TOO, on a form opened from its address. With nothing
 * under the form, the course opened ON TOP of it: the form was never left,
 * so nothing asked, and the question came minutes later from another page.
 */
// Emptied first: a form holding changes asks the browser before a reload.
await admin.getByTestId('coursework-title').filter({ visible: true }).first().fill('');
await admin.reload();
await admin.getByTestId('coursework-title').filter({ visible: true }).first().waitFor({ timeout: 30000 });
await admin.getByTestId('coursework-title').filter({ visible: true }).first().fill(ABANDONED);
await tap(admin, 'up-to-course-from-edit');
const parentAsked = await admin.getByTestId('leave-confirm').waitFor({ timeout: 10000 }).then(() => true, () => false);
check('the course link above a form opened by its address asks first, and the form stays', parentAsked && (await typedStill()));
if (parentAsked) await tap(admin, 'leave-stay');
await admin.getByTestId('leave-confirm').waitFor({ state: 'detached', timeout: 10000 }).catch(() => {});
/*
 * FILES FIRST, SAVE LATER (Faisal's choice): a file goes onto a new assignment
 * before it is saved — and discarding the form takes the file with it.
 */
const PDF_BYTES = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n');
const HELD = 'Draft notes.pdf';
const heldChooser = admin.waitForEvent('filechooser');
await tap(admin, 'attachments-add-coursework');
await (await heldChooser).setFiles({ name: HELD, mimeType: 'application/pdf', buffer: PDF_BYTES });
await admin.getByTestId(`attachment-${HELD}`).filter({ visible: true }).first().waitFor({ timeout: 30000 }).catch(() => {});
check('a file can be added to a new assignment before it is saved', await shows(admin, `attachment-${HELD}`));
await admin.goBack();
await tap(admin, 'leave-confirm');
await admin.getByTestId('coursework-new').filter({ visible: true }).first().waitFor({ timeout: 15000 });
const heldGone = async () => (await readCollection('attachmentUploads')).length === 0;
await until(heldGone, (gone) => gone);
check(
  'Discard leaves, and nothing was created — nor kept of the file it held',
  !(await readCollection('coursework')).some((c) => c.fields.title.stringValue === ABANDONED) && (await heldGone()),
);
await tap(admin, 'coursework-new');
await admin.getByTestId('coursework-instructions').waitFor({ timeout: 30000 });
await admin.getByTestId('coursework-title').fill(CW);
/*
 * Formatted instructions, typed the way a teacher types them: a toolbar
 * button for bold, the "- " shortcut for a list, an Arabic line, and a link
 * on selected words. What is stored is the markdown the reader renders.
 */
const ARABIC = 'مِنْ عَلَامَةِ الاعْتِمَادِ عَلَى العَمَلِ';
const box = admin.getByTestId('coursework-instructions');
await box.click();
await admin.keyboard.type('Recite the first hikma ');
await tap(admin, 'rich-bold');
await admin.keyboard.type('aloud');
await tap(admin, 'rich-bold');
await admin.keyboard.press('Enter');
await admin.keyboard.type('- Once slowly');
await admin.keyboard.press('Enter');
await admin.keyboard.type('Once from memory');
await admin.keyboard.press('Enter');
await admin.keyboard.press('Enter');
await admin.keyboard.insertText(ARABIC);
await admin.keyboard.press('Enter');
await admin.keyboard.type('Notes');
await admin.keyboard.press('Shift+Home');
await tap(admin, 'rich-link');
await admin.getByTestId('link-address').fill('https://example.org/notes');
check('the link sheet offers the selected words', (await admin.getByTestId('link-text').inputValue()) === 'Notes');
await tap(admin, 'link-add');
await admin.getByTestId('link-add').waitFor({ state: 'detached', timeout: 10000 });
const INSTRUCTIONS = `Recite the first hikma **aloud**\n\n- Once slowly\n- Once from memory\n\n${ARABIC}\n\n[Notes](https://example.org/notes)`;
await shot(admin, '39-instructions-editor');
await admin.getByTestId('coursework-audience').filter({ hasText: 'Goes to the' }).waitFor({ timeout: 15000 });
check(
  'before posting, the teacher is told who it goes to',
  /Goes to the \d+ students? in Hikam Foundations/.test(await admin.getByTestId('coursework-audience').innerText()),
);
/*
 * A file added before the first save goes with it when it is posted, and
 * POST WAITS FOR IT. The upload is slowed so there is a moment to tap Post
 * in: a Post that went then would leave the form, and leaving stops the
 * upload, so the file would silently not be on the assignment.
 */
const NOTES = 'Hikma notes.pdf';
const mediaStore = new RegExp(`127\\.0\\.0\\.1:${PORTS.s3}/`);
const slowPut = async (route) => {
  if (route.request().method() === 'PUT') await new Promise((r) => setTimeout(r, 4000));
  return route.continue();
};
await admin.route(mediaStore, slowPut);
const notesChooser = admin.waitForEvent('filechooser');
await tap(admin, 'attachments-add-coursework');
await (await notesChooser).setFiles({ name: NOTES, mimeType: 'application/pdf', buffer: PDF_BYTES });
await admin.getByText('Uploading…').filter({ visible: true }).first().waitFor({ timeout: 10000 });
// FORCED: past the browser's own wait for an enabled button, as a tap is.
await admin.getByTestId('coursework-post').filter({ visible: true }).first().click({ force: true });
const waitingSaid = await showsText(admin, 'Ready once every file is up.');
await shot(admin, '39b-post-waits-for-upload');
await admin.getByTestId(`attachment-${NOTES}`).filter({ visible: true }).first().waitFor({ timeout: 30000 }).catch(() => {});
await admin.unroute(mediaStore);
check(
  'Post tapped while a file uploads waits, and says why: nothing posted, the form still open',
  waitingSaid &&
    !(await readCollection('coursework')).some((c) => c.fields.title.stringValue === CW) &&
    (await shows(admin, 'coursework-post')),
);
// DOUBLE-CLICKED, as a hurried teacher does: one assignment, not two.
await admin.getByTestId('coursework-post').filter({ visible: true }).first().dblclick();
// A new assignment becomes its own page once posted.
await admin.getByTestId('coursework-tab-students').waitFor({ timeout: 20000 });
// POSTED IS THE DOCUMENT'S STATE, and on the page the absence of the draft's
// notice. A chip saying "posted" was the old evidence — and "Not posted", the
// draft's own words, satisfied a check for the word just as well.
const postedNow = (await readCollection('coursework')).filter((c) => c.fields.title.stringValue === CW);
check(
  'a posted assignment opens on its page, as posted',
  (await screenTitle(admin)) === CW &&
    postedNow.length === 1 &&
    postedNow[0].fields.status?.stringValue === 'posted' &&
    !(await showsText(admin, 'Not posted')),
  postedNow.map((c) => c.fields.status?.stringValue).join(','),
);
// The page opens on Students; the files are with the instructions.
await tap(admin, 'coursework-tab-instructions');
await admin.getByTestId(`attachment-${NOTES}`).filter({ visible: true }).first().waitFor({ timeout: 20000 }).catch(() => {});
check('a file added before the first save is on the posted assignment', await shows(admin, `attachment-${NOTES}`));
await admin.waitForTimeout(1500);
check(
  'a double-clicked Post posts one assignment',
  (await readCollection('coursework')).filter((c) => c.fields.title.stringValue === CW).length === 1,
);
const storedInstructions = (await readCollection('coursework')).find((c) => c.fields.title.stringValue === CW)?.fields.instructions
  ?.stringValue;
check(
  'the formatted instructions are stored as the reader’s markdown',
  storedInstructions === INSTRUCTIONS,
  JSON.stringify(storedInstructions),
);

await tap(admin, 'coursework-edit');
const worksheetChooser = admin.waitForEvent('filechooser');
await tap(admin, 'attachments-add-coursework');
await (await worksheetChooser).setFiles({
  name: WORKSHEET,
  mimeType: 'application/pdf',
  buffer: Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n'),
});
// The assignment page under this form lists it too, on its Instructions tab.
await admin.getByTestId(`attachment-${WORKSHEET}`).filter({ visible: true }).first().waitFor({ timeout: 30000 });
check('a worksheet attaches to a posted assignment', await shows(admin, `attachment-${WORKSHEET}`));

/*
 * ANOTHER TEACHER'S EDIT IS NOT OVERWRITTEN. While this form is open the
 * title is changed elsewhere; saving the form is refused and says why, and
 * the other change stands.
 */
const cwId = (await readCollection('coursework')).find((c) => c.fields.title.stringValue === CW)?.name.split('/').pop();
await patchField('coursework', cwId, 'title', 'Changed elsewhere');
await tap(admin, 'coursework-save');
const refusedSave = admin.getByTestId('notice-error').filter({ hasText: 'Someone else changed' });
await refusedSave.waitFor({ timeout: 20000 });
check(
  'saving over another teacher’s edit is refused, and theirs stands',
  (await readCollection('coursework')).find((c) => c.name.endsWith(`/${cwId}`))?.fields.title.stringValue === 'Changed elsewhere',
);
// Said where the teacher is looking: beside Save, not at the top of a form
// that is taller than the phone.
const refusedAt = await refusedSave.boundingBox();
const viewHeight = admin.viewportSize()?.height ?? 0;
check(
  'the refusal is in view beside the button that was pressed',
  !!refusedAt && refusedAt.y >= 0 && refusedAt.y + refusedAt.height <= viewHeight,
  JSON.stringify({ refusedAt, viewHeight }),
);
await patchField('coursework', cwId, 'title', CW);

// The student: it is on To do, and the worksheet is on it.
await goHome(student, 0);
const cwCard = student.locator(`[data-testid="next-up-${CW}"], [data-testid="task-${CW}"]`).filter({ visible: true }).first();
await cwCard.waitFor({ timeout: 20000 });
check('the posted assignment is on the student’s To do', await cwCard.isVisible());
await cwCard.click();
await student.getByTestId('work-note').waitFor({ timeout: 20000 });
await student.getByTestId(`attachment-${WORKSHEET}`).waitFor({ timeout: 20000 });
check('the student sees the teacher’s worksheet', await shows(student, `attachment-${WORKSHEET}`));
check('…and the file added before the assignment was first saved', await shows(student, `attachment-${NOTES}`));
// And the instructions as written: bold is bold and not asterisks, the
// Arabic line runs right to left, the link is a link.
const shown = await student.evaluate((arabic) => {
  const byText = (text) =>
    [...document.querySelectorAll('div[dir], span, div')].find((e) => e.childElementCount === 0 && e.textContent === text);
  const bold = byText('aloud');
  const rtl = [...document.querySelectorAll('div, span')].find((e) => e.textContent === arabic && e.childElementCount <= 1);
  const link = [...document.querySelectorAll('[role="link"], a')].find((e) => e.textContent === 'Notes');
  return {
    bold: bold ? getComputedStyle(bold).fontWeight : null,
    rtl: rtl ? getComputedStyle(rtl).direction : null,
    link: !!link,
    stars: document.body.innerText.includes('**'),
  };
}, ARABIC);
check(
  'the student reads the instructions formatted, Arabic right to left',
  shown.bold === '700' && shown.rtl === 'rtl' && shown.link && !shown.stars,
  JSON.stringify(shown),
);

// A formatted answer, typed in the same editor the teacher used.
await student.getByTestId('work-note').click();
await student.keyboard.type('Its meaning, in my own words: hope rests on ');
await tap(student, 'rich-bold');
await student.keyboard.type('God');
await tap(student, 'rich-bold');
await student.keyboard.type(', not on what I did.');
// LEFT AT ONCE — inside the pause before the save goes. The answer is kept.
await student.goBack();
await cwCard.waitFor({ timeout: 20000 });
await cwCard.click();
const answerKept = await student
  .waitForFunction(() => document.querySelector('[data-testid="work-note"]')?.textContent.includes('not on what I did.'), null, { timeout: 15000 })
  .then(() => true, () => false);
const draftNote = (await readCollection('drafts')).find((d) => d.fields.courseworkId?.stringValue === cwId)?.fields.note?.stringValue ?? '';
check('an answer typed just before leaving is kept', answerKept && draftNote.includes('**God**'), JSON.stringify(draftNote));

/*
 * A LINK WITH NOTHING SELECTED. Typed and then toggled, the words joined the
 * run of text the caret was in, and the whole run became the link; and the
 * link button had no way to take a link off.
 */
const storedNote = (wanted) =>
  until(
    async () => (await readCollection('drafts')).find((d) => d.fields.courseworkId?.stringValue === cwId)?.fields.note?.stringValue ?? '',
    wanted,
  );
await student.getByTestId('work-note').click();
await student.keyboard.press('ControlOrMeta+End');
await student.keyboard.type(' My source is ');
await tap(student, 'rich-link');
await student.getByTestId('link-address').fill('https://example.com/tafsir');
await student.getByTestId('link-text').fill('the tafsir');
await tap(student, 'link-add');
const linkedNote = await storedNote((n) => n.includes('tafsir'));
await student.keyboard.press('ArrowLeft');
// The link button on a link edits it (app-kit's rules, as Google Docs);
// Remove link takes it off and keeps the words.
await tap(student, 'rich-link');
await tap(student, 'link-remove');
const unlinkedNote = await storedNote((n) => n.includes('tafsir') && !n.includes('](https://example.com/tafsir)'));
check(
  'a link added with nothing selected links its own words only, and Remove link takes it off',
  linkedNote.includes('My source is [the tafsir](https://example.com/tafsir)') &&
    unlinkedNote.includes('My source is the tafsir') &&
    !unlinkedNote.includes('](https://example.com/tafsir)'),
  JSON.stringify({ linkedNote, unlinkedNote }),
);

/*
 * ONE STUDENT, TWO DEVICES. A screen left open on one kept the answer it
 * opened with, and its next keystroke stored that over what was written on
 * the other since. The open screen now follows the stored answer while
 * nothing typed on it is waiting, so each device adds to the other's.
 */
const noteHas = (page, text) =>
  page
    .waitForFunction((t) => document.querySelector('[data-testid="work-note"]')?.textContent.includes(t), text, { timeout: 20000 })
    .then(() => true, () => false);
// This sign-in goes by the keyboard alone, as on a phone whose keyboard covers
// the button: Enter in the email field moves to the password, Enter there signs in.
const secondDevice = await newSession('student-second-device');
await secondDevice.getByTestId('signin-email').fill('fatima@example.com');
await secondDevice.getByTestId('signin-email').press('Enter');
check(
  "the email field's Enter moves to the password field",
  await secondDevice.evaluate(() => document.activeElement?.getAttribute('data-testid') === 'signin-password'),
);
await secondDevice.keyboard.type('StudentPass123!');
await secondDevice.keyboard.press('Enter');
const secondFirst = await firstOf(secondDevice, 'rules-agree', 'tab-classes');
check("the password field's Enter signs the student in", secondFirst !== 'neither');
check('agreed on one device, the rules are not asked on another', secondFirst === 'tab-classes', secondFirst);
await secondDevice.goto(`${WEB}${pushPaths.work(cwId)}`, { waitUntil: 'domcontentloaded' });
await noteHas(secondDevice, 'not on what I did.');
await student.getByTestId('work-note').click();
await student.keyboard.press('Control+End');
await student.keyboard.type(' Finished on the first device.');
const followed = await noteHas(secondDevice, 'Finished on the first device.');
await secondDevice.getByTestId('work-note').click();
await secondDevice.keyboard.press('Control+End');
await secondDevice.keyboard.type(' Checked on the second.');
const bothNotes = await until(
  async () => (await readCollection('drafts')).find((d) => d.fields.courseworkId?.stringValue === cwId)?.fields.note?.stringValue ?? '',
  (note) => note.includes('Finished on the first device.') && note.includes('Checked on the second.'),
);
check(
  'an answer open on two devices keeps what each one wrote',
  followed && bothNotes.includes('Finished on the first device.') && bothNotes.includes('Checked on the second.'),
  JSON.stringify(bothNotes),
);
await secondDevice.context().close();
await noteHas(student, 'Checked on the second.');

/*
 * TRY AGAIN DRAWS THE SERVER'S COPY. A document the browser kept in an old
 * shape broke its screen, and Try again redrew it from that same cache every
 * time: the screen's own listener went with the screen, so nothing fetched
 * the migrated copy. Here the student's work loses a field on the server (the
 * old shape), the open screen breaks on it, the server is put right (the
 * migration), and Try again must draw the page.
 */
const workOwner = (await readCollection('students'))
  .find((st) => st.fields.email.stringValue === 'fatima@example.com')
  .name.split('/')
  .pop();
const fatimaSubId = `${workOwner}_${cwId}`;
const subField = async (field, value) => {
  const r = await fetch(`${FS_READ}/submissions/${fatimaSubId}?updateMask.fieldPaths=${field}`, {
    method: 'PATCH',
    headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
    // No value under the mask deletes the field: the old shape.
    body: JSON.stringify({ fields: value === undefined ? {} : { [field]: value } }),
  });
  if (!r.ok) throw new Error(`patch submissions/${fatimaSubId}: ${r.status}`);
};
await subField('attempts', undefined);
const brokeOnOldShape = await student
  .getByTestId('page-failed')
  .filter({ visible: true })
  .first()
  .waitFor({ timeout: 20000 })
  .then(() => true, () => false);
await subField('attempts', { arrayValue: {} });
await tap(student, 'page-failed-retry');
const drawnAgain = await student
  .getByTestId('work-note')
  .filter({ visible: true })
  .first()
  .waitFor({ timeout: 30000 })
  .then(() => true, () => false);
check(
  'Try again draws the server’s copy of a document the browser kept in an old shape',
  brokeOnOldShape && drawnAgain && (await student.getByTestId('page-failed').filter({ visible: true }).count()) === 0,
  `broke ${brokeOnOldShape}, drawn again ${drawnAgain}`,
);

/*
 * LEAVING MID-UPLOAD ASKS, because leaving stops it. The upload is slowed so
 * there is a moment to leave in; Stay lets it finish.
 */
await student.route(mediaStore, slowPut);
const pageChooser = student.waitForEvent('filechooser');
await tap(student, 'attachments-add-work');
await (await pageChooser).setFiles({ name: PAGE, mimeType: 'image/png', buffer: pagePhoto() });
await student.getByText('Uploading…').filter({ visible: true }).first().waitFor({ timeout: 10000 });
await student.goBack();
await student.getByTestId('leave-confirm').waitFor({ timeout: 10000 });
check('leaving while a file uploads asks first', await showsText(student, 'A file is still uploading'));
await tap(student, 'leave-stay');
await student.getByTestId(`attachment-${PAGE}`).waitFor({ timeout: 30000 });
await student.unroute(mediaStore);
check('Stay lets the upload finish', await shows(student, `attachment-${PAGE}`));

/*
 * FILES ARE LINKS (Faisal, 2026-10-13): tapping one opens it in a tab of its
 * own, whatever it is, and nothing is drawn or played on the page.
 *
 * A recitation and a note chosen together, the large one first, are listed in
 * the order chosen — not the order they arrive, which put the small one first
 * and swapped the rows as they landed.
 */
const RECITATION = 'Recitation.m4a';
const NOTE_FILE = 'Notes.txt';
const twoChooser = student.waitForEvent('filechooser');
await tap(student, 'attachments-add-work');
await (await twoChooser).setFiles([
  { name: RECITATION, mimeType: 'audio/mp4', buffer: readFileSync(AUDIO_FIXTURE) },
  { name: NOTE_FILE, mimeType: 'text/plain', buffer: Buffer.from('Two takes; the second is the one to hear.\n') },
]);
await student.getByTestId(`attachment-${NOTE_FILE}`).waitFor({ timeout: 60000 });
await student.getByTestId(`attachment-${RECITATION}`).waitFor({ timeout: 60000 });
const attachedOrder = await student.evaluate(() =>
  [...document.querySelectorAll('[data-testid^="attachment-"]')]
    .filter((e) => e.checkVisibility())
    .map((e) => e.getAttribute('data-testid'))
    .filter((id) => !/^attachment-(open|remove)-/.test(id)),
);
check(
  'files chosen together are listed in the order chosen, the large one first',
  attachedOrder.indexOf(`attachment-${RECITATION}`) >= 0 &&
    attachedOrder.indexOf(`attachment-${RECITATION}`) < attachedOrder.indexOf(`attachment-${NOTE_FILE}`),
  attachedOrder.join(', '),
);
const recitationKey = keyIn(
  (await readCollection('drafts')).filter((d) => d.fields.courseworkId?.stringValue === cwId),
  RECITATION,
);
check(
  'a recitation is a link: it opens in a tab of its own, on the recitation',
  recitationKey !== undefined && (await opens(student, RECITATION)) === recitationKey,
);
check(
  '…and nothing is drawn or played in the list',
  (await student.locator('[data-testid="attachments-work"] :is(img, audio, video)').count()) === 0,
);

/*
 * OPENED ONCE, however hurried the hand: the link is minted for the tap, and a
 * second tap while it is on its way must not open a second tab. The link is
 * slowed so there is a moment to tap in; FORCED, as a tap is.
 */
const mintLink = '**/getAttachmentUrl';
await student.route(mintLink, async (route) => {
  await new Promise((r) => setTimeout(r, 1500));
  return route.continue();
});
const tabs = [];
const countTab = (tab) => {
  watchPage(tab, 'attachment-tab');
  tabs.push(tab);
};
student.on('popup', countTab);
await tap(student, `attachment-open-${NOTE_FILE}`);
const openingSaid = await showsText(student, 'Opening…');
await student.getByTestId(`attachment-open-${NOTE_FILE}`).filter({ visible: true }).first().click({ force: true });
await student.waitForTimeout(4000);
student.off('popup', countTab);
await student.unroute(mintLink);
check('a file tapped twice while it opens opens once, and says it is opening', openingSaid && tabs.length === 1, `${tabs.length} tabs`);
for (const tab of tabs) await tab.close();

/*
 * A FILE THE BROWSER ONLY DOWNLOADS — a Word file anywhere, a PDF where there
 * is no viewer — is saved from the page under its own name, with no tab left
 * blank behind it. Then the bin takes it off again.
 */
const OUTLINE = 'Outline.docx';
const outlineChooser = student.waitForEvent('filechooser');
await tap(student, 'attachments-add-work');
await (await outlineChooser).setFiles({
  name: OUTLINE,
  mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  buffer: wordFile('Three points, then the conclusion.'),
});
await student.getByTestId(`attachment-${OUTLINE}`).filter({ visible: true }).first().waitFor({ timeout: 60000 });
const outlineTabs = [];
const countOutlineTab = (tab) => {
  watchPage(tab, 'attachment-outline-tab');
  outlineTabs.push(tab);
};
student.on('popup', countOutlineTab);
const saving = student.waitForEvent('download', { timeout: 20000 }).catch(() => null);
await tap(student, `attachment-open-${OUTLINE}`);
const saved = await saving;
await student.waitForTimeout(1500);
student.off('popup', countOutlineTab);
check(
  'a Word file is saved under its own name, and no tab opens for it',
  saved?.suggestedFilename() === OUTLINE && outlineTabs.length === 0,
  `${saved?.suggestedFilename()} · ${outlineTabs.length} tabs`,
);
await tap(student, `attachment-remove-${OUTLINE}`);
await student.getByTestId(`attachment-${OUTLINE}`).waitFor({ state: 'detached', timeout: 20000 }).catch(() => {});
check(
  'the bin takes a file off',
  !(await shows(student, `attachment-${OUTLINE}`)) &&
    keyIn((await readCollection('drafts')).filter((d) => d.fields.courseworkId?.stringValue === cwId), OUTLINE) === undefined,
);

/*
 * OFFLINE, A SAVE NEVER ANSWERS until the connection is back. The answer
 * said "Saving…" for as long as it was down, and Hand in spun without a
 * word. It now says the answer is not sent yet, and Hand in says why it
 * cannot; back online, the answer goes.
 */
await student.context().setOffline(true);
await student.getByTestId('work-note').click();
await student.keyboard.press('ControlOrMeta+End');
await student.keyboard.type(' Written offline.');
const notSentYet = await student
  .getByText('Not sent yet', { exact: false })
  .filter({ visible: true })
  .first()
  .waitFor({ timeout: 15000 })
  .then(() => true, () => false);
await tap(student, 'work-hand-in');
const handInSaysWhy = await student
  .getByTestId('notice-error')
  .filter({ hasText: 'not saved yet' })
  .waitFor({ timeout: 20000 })
  .then(() => true, () => false);
await student.context().setOffline(false);
const sentWhenBack = await student
  .getByTestId('work-saved')
  .filter({ hasText: 'Saved.' })
  .waitFor({ timeout: 30000 })
  .then(() => true, () => false);
check(
  'offline, the answer says it is not sent yet, Hand in says why it cannot, and back online it goes',
  notSentYet && handInSaysWhy && sentWhenBack,
  JSON.stringify({ notSentYet, handInSaysWhy, sentWhenBack }),
);

/*
 * TYPED OFFLINE OVER AN OLDER ANSWER. A phone with no signal queued its
 * save; the essay was written on the laptop meanwhile; the phone's save
 * arrived later and replaced the essay, and the laptop then followed it.
 * Now the phone's save is refused, the essay stays, and the phone keeps what
 * it typed aside, on screen, to copy from.
 */
// The laptop's essay keeps what was written before, formatting and all: the
// teacher's view of it is checked further on.
const ESSAY_TAIL = 'HUNT: the rest of the essay, written on the laptop.';
let ESSAY = '';
await student.context().setOffline(true);
await student.getByTestId('work-note').click();
await student.keyboard.press('ControlOrMeta+End');
await student.keyboard.type(' Bus notes.');
await student.getByText('Not sent yet', { exact: false }).filter({ visible: true }).first().waitFor({ timeout: 15000 }).catch(() => {});
{
  const draftDoc = (await readCollection('drafts')).find((d) => d.fields.courseworkId?.stringValue === cwId);
  ESSAY = `${draftDoc.fields.note.stringValue}\n\n${ESSAY_TAIL}`;
  const r = await fetch(`${FS_READ}/drafts/${draftDoc.name.split('/').pop()}?updateMask.fieldPaths=note&updateMask.fieldPaths=updatedAt&updateMask.fieldPaths=basedOn`, {
    method: 'PATCH',
    headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      fields: {
        note: { stringValue: ESSAY },
        updatedAt: { integerValue: String(Date.now()) },
        basedOn: { integerValue: draftDoc.fields.updatedAt.integerValue },
      },
    }),
  });
  if (!r.ok) throw new Error(`the laptop's save failed: ${r.status}`);
}
await student.context().setOffline(false);
const keptAside = await student
  .getByTestId('work-set-aside')
  .filter({ hasText: 'Bus notes.' })
  .waitFor({ timeout: 30000 })
  .then(() => true, () => false);
await student.waitForTimeout(1500);
const storedNow = (await readCollection('drafts')).find((d) => d.fields.courseworkId?.stringValue === cwId)?.fields.note?.stringValue;
const editorFollows = await student
  .waitForFunction((t) => document.querySelector('[data-testid="work-note"]')?.textContent.includes(t), ESSAY_TAIL, { timeout: 15000 })
  .then(() => true, () => false);
check(
  'an answer typed offline over an older one does not replace the newer, and is kept aside on screen',
  keptAside && storedNow === ESSAY && editorFollows,
  JSON.stringify({ keptAside, storedNow, editorFollows }),
);

// DOUBLE-CLICKED: handed in once, and no refusal shown over work that went in.
await student.getByTestId('work-hand-in').filter({ visible: true }).first().dblclick();
await student.getByTestId('work-handed-in').waitFor({ timeout: 20000 });
await student.waitForTimeout(1500);
const handIns = (await readCollection('submissionEvents')).filter(
  (e) => e.fields.courseworkId?.stringValue === cwId && e.fields.kind?.stringValue === 'handIn',
).length;
check(
  'a double-clicked Hand in hands in once, with no error',
  (await shows(student, 'work-handed-in')) && handIns === 1 && !(await shows(student, 'notice-error')),
  `hand-ins recorded: ${handIns}`,
);
// The page handed in is a link like any other: no preview in the row, and
// tapping it opens the picture itself.
const pageKey = keyIn(
  (await readCollection('submissions')).filter((d) => d.fields.courseworkId?.stringValue === cwId),
  PAGE,
);
check(
  'the handed-in page is a link to the picture, with nothing drawn in its row',
  (await student.locator(`[data-testid="attachment-${PAGE}"] img`).count()) === 0 &&
    pageKey !== undefined &&
    (await opens(student, PAGE)) === pageKey,
);
await shot(student, '40-work-handed-in');

// Take back, and the work is theirs to change again; hand in again.
await tap(student, 'work-take-back');
await student.getByTestId('work-hand-in').waitFor({ timeout: 20000 });
// The draft comes back as its own snapshot, a moment after the form does.
const noteBack = await student
  .waitForFunction(() => document.querySelector('[data-testid="work-note"]')?.textContent.startsWith('Its meaning'), null, { timeout: 15000 })
  .then(() => true, () => false);
await student.getByTestId(`attachment-${PAGE}`).waitFor({ timeout: 15000 }).catch(() => {});
check(
  'taking it back reopens the work, note and page kept',
  (await student.getByTestId('work-handed-in').count()) === 0 && noteBack && (await shows(student, `attachment-${PAGE}`)),
);
await tap(student, 'work-hand-in');
await student.getByTestId('work-handed-in').waitFor({ timeout: 20000 });

// The teacher: it is waiting to be graded, and Grade opens Fatima's work.
await openHikam(admin);
await tap(admin, 'nav-coursework');
await tap(admin, `coursework-${CW}`);
await admin.getByTestId('work-row-Fatima Ahmed').waitFor({ timeout: 20000 });
check('the class page lists her as to grade', /To grade/.test(await admin.getByTestId('work-row-Fatima Ahmed').innerText()));
await tap(admin, 'coursework-grade');
await admin.getByTestId('grade-points').waitFor({ timeout: 20000 });
check('Grade opens the student who handed in', (await screenTitle(admin)) === 'Fatima Ahmed');
const boldGod = await admin.evaluate(() => {
  const el = [...document.querySelectorAll('div, span')].find((e) => e.childElementCount === 0 && e.textContent === 'God');
  return el ? getComputedStyle(el).fontWeight : null;
});
check(
  'the teacher sees the answer, formatted, and opens the page',
  (await showsText(admin, 'hope rests on')) && boldGod === '700' && (await opens(admin, PAGE)) === pageKey,
  `bold: ${boldGod}`,
);
const handInHistory = await admin.getByTestId('grade-history').innerText().catch(() => '');
check(
  'the hand-in history shows each hand-in and the take-back',
  (handInHistory.match(/Handed in/g) ?? []).length === 2 && /Taken back/.test(handInHistory),
  handInHistory.replace(/\s+/g, ' '),
);
// LEFT AT ONCE: the grade typed a moment before Back is stored, not dropped.
await admin.getByTestId('grade-points').fill('9');
await admin.goBack();
await admin.getByTestId('coursework-tab-students').waitFor({ timeout: 20000 });
const gradeOf = async (name) =>
  (await readCollection('grades')).find((g) => g.fields.courseworkId?.stringValue === cwId && g.name.includes(name))?.fields;
const fatimaUid = (await readCollection('students')).find((d) => d.fields.email?.stringValue === 'fatima@example.com')?.name.split('/').pop();
check('a grade typed just before leaving is stored', (await gradeOf(fatimaUid))?.grade?.mapValue?.fields?.points?.integerValue === '9');
await tap(admin, 'work-row-Fatima Ahmed');
await admin.getByTestId('grade-points').waitFor({ timeout: 20000 });
// J and K walk the class list; a key typed into a field is typing.
await admin.evaluate(() => document.activeElement?.blur());
const titleIs = (name) =>
  admin
    .waitForFunction(
      (n) => [...document.querySelectorAll('[data-testid="screen-title"]')].some((e) => e.offsetParent !== null && e.textContent.trim().startsWith(n)),
      name,
      { timeout: 15000 },
    )
    .catch(() => {});
await admin.keyboard.press('k');
await titleIs('Bilal Khan');
const afterK = await screenTitle(admin);
await admin.evaluate(() => document.activeElement?.blur());
await admin.keyboard.press('j');
await titleIs('Fatima Ahmed');
const afterJ = await screenTitle(admin);
await admin.getByTestId('grade-points').filter({ visible: true }).first().waitFor({ timeout: 15000 });
check('K and J step to the previous and next student', afterK === 'Bilal Khan' && afterJ === 'Fatima Ahmed', `${afterK} → ${afterJ}`);
await shot(admin, '41-grade');

/*
 * ONE STUDENT'S REASON STAYS WITH THEM. The grading screen stays mounted from
 * one student to the next, and the "More time, or not required" editor left
 * open carried the reason typed for one student onto the next, one tap from
 * being theirs and shown to them.
 */
await tap(admin, 'grade-options');
await admin.getByTestId('grade-reason').filter({ visible: true }).first().fill('HUNT: for Fatima alone');
await admin.evaluate(() => document.activeElement?.blur());
await admin.keyboard.press('k');
await titleIs('Bilal Khan');
const carried = await admin
  .getByTestId('grade-reason')
  .filter({ visible: true })
  .evaluateAll((els) => els.map((e) => e.value ?? e.textContent));
check('a reason typed for one student is not on the next student’s page', carried.length === 0, JSON.stringify(carried));

/*
 * A CLEARED DATE IS A FIELD BEING RETYPED. One Backspace emptied "New date",
 * the late date was worked out from '' and the whole grade page went, with
 * the reason typed above it.
 */
await tap(admin, 'grade-options');
await admin.getByTestId('grade-reason').filter({ visible: true }).first().fill('HUNT: date cleared');
await admin.getByLabel('New date').fill('');
await admin.waitForTimeout(300);
check(
  'clearing the new date keeps the form, and Give more time waits for a date',
  (await admin.getByTestId('grade-reason').filter({ visible: true }).first().inputValue()) === 'HUNT: date cleared' &&
    (await admin.getByTestId('grade-more-time').filter({ visible: true }).first().getAttribute('aria-disabled')) === 'true',
);
await tap(admin, 'grade-options');
await admin.evaluate(() => document.activeElement?.blur());
await admin.keyboard.press('j');
await titleIs('Fatima Ahmed');

// SAVED IS NOT RETURNED. The student's own screen, live, shows no grade; the
// record they can read carries none either.
await student.waitForTimeout(2000);
const subBefore =
  (await readCollection('submissions')).find(
    (d) => d.fields.courseworkId?.stringValue === cwId && d.fields.state?.stringValue === 'handedIn',
  )?.fields ?? {};
check(
  'a saved grade does not reach the student until it is returned',
  (await student.getByTestId('work-returned').count()) === 0 &&
    !(await showsText(student, '9/10')) &&
    subBefore.state?.stringValue === 'handedIn' &&
    !subBefore.returned?.mapValue,
  JSON.stringify(subBefore.returned ?? null),
);

/*
 * FOR A SCREEN READER: the feedback box is named, the save line is announced,
 * and the class list says whose work is open. None of the three was.
 */
const feedbackNamed = await admin.getByRole('textbox', { name: 'Feedback' }).filter({ visible: true }).count();
const statusLive = await admin.getByTestId('grade-status').filter({ visible: true }).first().getAttribute('aria-live');
// The class list sits beside the work only on a desk-wide screen; on a
// phone's width it is not drawn, and there is nothing to mark.
await admin.setViewportSize({ width: 1280, height: 900 });
await admin.locator('[data-testid^="grade-list-"]').filter({ visible: true }).first().waitFor({ timeout: 15000 }).catch(() => {});
const openRows = await admin
  .locator('[data-testid^="grade-list-"][aria-current="true"]')
  .evaluateAll((rows) => rows.map((r) => r.getAttribute('data-testid')));
const gradedName = await screenTitle(admin);
/*
 * ONE FORM AT EVERY WIDTH. Crossing the desk breakpoint rebuilt the grade
 * form, so what was typed and not yet stored went with it, and a return
 * straight after sent the stored grade without the feedback just typed. A
 * grade that does not fit is never stored, so it shows the loss every time,
 * not only on a slow machine.
 */
const pointsBox = () => admin.getByTestId('grade-points').filter({ visible: true }).first();
await pointsBox().fill('11');
await admin.setViewportSize({ width: 390, height: 844 });
await admin.locator('[data-testid^="grade-list-"]').first().waitFor({ state: 'hidden', timeout: 15000 });
const keptAcross = await pointsBox().inputValue();
check('a grade typed at a desk is still on the form once the window narrows', keptAcross === '11', keptAcross);
await pointsBox().fill('9');
check(
  'the grading form names its feedback box, announces its saves, and marks whose work is open',
  feedbackNamed >= 1 && statusLive === 'polite' && openRows.length === 1 && openRows[0] === `grade-list-${gradedName}`,
  JSON.stringify({ feedbackNamed, statusLive, openRows, gradedName }),
);

// Feedback typed and returned with Ctrl + Enter at once: what is on the
// screen goes back, the feedback included, not what was stored a moment ago.
await admin.getByTestId('grade-feedback').fill('Clear, and in your own words.');
await admin.keyboard.press('Control+Enter');
await student.getByTestId('work-returned').waitFor({ timeout: 20000 });
const returnedText = await student.getByTestId('work-returned').innerText();
check(
  'Ctrl + Enter returns at once, with the feedback just typed',
  /9\/10/.test(returnedText) && /in your own words/.test(returnedText),
  returnedText.replace(/\s+/g, ' '),
);
await shot(student, '42-work-returned');

/*
 * A RETURNED GRADE IS CHANGED ON PURPOSE. It used to go to the student as it
 * was typed: emptying the 9 to type 10 took the grade away, then sent a 1,
 * then the 10, each a new return, told and recorded. Now nothing leaves the
 * form until Send the change, and then once.
 */
const returnedPoints = admin.getByTestId('grade-points').filter({ visible: true }).first();
await returnedPoints.fill('');
await returnedPoints.fill('1');
await returnedPoints.fill('10');
await admin.waitForTimeout(2000);
const midway = (await student.getByTestId('work-returned').innerText()).replace(/\s+/g, ' ');
await tap(admin, 'grade-send-change');
await student.getByText('10/10').first().waitFor({ timeout: 20000 }).catch(() => {});
const sentText = (await student.getByTestId('work-returned').innerText()).replace(/\s+/g, ' ');
const returnedSeq = Number(
  (await readCollection('submissions')).find((d) => d.fields.courseworkId?.stringValue === cwId && d.fields.returned?.mapValue)
    ?.fields.returned.mapValue.fields.seq.integerValue,
);
check(
  'a change to a returned grade reaches the student once, when it is sent',
  /9\/10/.test(midway) && /10\/10/.test(sentText) && returnedSeq === 2,
  `${midway} → ${sentText}, return ${returnedSeq}`,
);

/*
 * STOPPED, AND TAKEN AGAIN. Stopping marks everyone without dates of their
 * own as missed; Take work again puts them back on the assignment's dates.
 * Asserted on the records the students' screens read, with a floor: an
 * empty class would pass any "every".
 */
const ownDates = (d) => !!d.fields.moreTime?.mapValue || d.fields.returned?.mapValue?.fields?.retry?.booleanValue === true;
const subsOf = async () => (await readCollection('submissions')).filter((d) => d.fields.courseworkId?.stringValue === cwId);
await admin.goBack();
await admin.getByTestId('coursework-tab-students').waitFor({ timeout: 20000 });
// THE ADDRESS FOLLOWS THE SCREEN. Were it left on the grade, the editor would
// be recorded after the grade, and Back from the editor would land there.
const backFromGrade = new URL(admin.url()).pathname;
check('Back from the grade takes the address to the assignment too', !backFromGrade.includes('/grade/'), backFromGrade);
await tap(admin, 'coursework-edit');
await tap(admin, 'coursework-close');
await tap(admin, 'coursework-close-confirm');
await admin.getByTestId('coursework-reopen').filter({ visible: true }).first().waitFor({ timeout: 20000 }).catch(() => {});
const stopped = await subsOf();
check(
  'stopping work closes everyone without dates of their own, and says when',
  stopped.some((d) => !ownDates(d)) &&
    stopped.every((d) => d.fields.closedEarly?.booleanValue === !ownDates(d)) &&
    (await showsText(admin, 'Stopped taking work on')),
  JSON.stringify(stopped.map((d) => [d.fields.studentUid.stringValue, d.fields.closedEarly?.booleanValue, ownDates(d)])),
);
await shot(admin, '42b-coursework-stopped');
await tap(admin, 'coursework-reopen');
await admin.getByTestId('coursework-close').filter({ visible: true }).first().waitFor({ timeout: 20000 }).catch(() => {});
const takenAgain = await subsOf();
const reopenedCw = (await readCollection('coursework')).find((c) => c.name.endsWith(`/${cwId}`));
check(
  'taking work again opens it for everyone it closed',
  takenAgain.length === stopped.length &&
    takenAgain.every((d) => d.fields.closedEarly?.booleanValue === false) &&
    'nullValue' in (reopenedCw?.fields.closedAt ?? {}),
  JSON.stringify(takenAgain.map((d) => [d.fields.studentUid.stringValue, d.fields.closedEarly?.booleanValue])),
);

// A TAPPED NOTIFICATION'S WEB END, with no tab open, is the app's address plus
// the path the message carries (pushPaths), which the service worker opens.
// Opened cold, it lands on the assignment. push-e2e.mjs taps every kind.
await student.goto(`${WEB}${pushPaths.work(cwId)}`, { waitUntil: 'domcontentloaded' });
await student.getByTestId('work-returned').waitFor({ timeout: 30000 }).catch(() => {});
check('a notification’s link opens the assignment it is about', (await screenTitle(student).catch(() => '')) === CW);

// UP, NOT FORWARD: the course named under the assignment goes back to the
// course page, and Back from there does not come down into the assignment.
// Back from the editor has once left the assignment hidden under another
// screen; keep that screen if it recurs.
await admin.goBack();
await admin
  .getByTestId('coursework-tab-students')
  .waitFor({ timeout: 20000 })
  .catch(async (error) => {
    console.log(`  Back from the editor left the address at ${new URL(admin.url()).pathname}`);
    await shot(admin, '42c-back-from-editor');
    throw error;
  });
await tap(admin, 'up-to-course-from-assignment');
await admin.getByTestId('nav-coursework').filter({ visible: true }).first().waitFor({ timeout: 15000 });
await admin.goBack();
await admin.waitForTimeout(1500);
check(
  'Back after a parent link does not return to the page left',
  !(await shows(admin, 'coursework-tab-students')) && (await shows(admin, 'course-open-Hikam Foundations')),
  await screenTitle(admin),
);

// ---------------------------------------------------------- archive cascade --
console.log('\nArchive cascade');
const courseState = async () =>
  Object.fromEntries(
    (await readCollection('courses')).map((d) => [
      d.fields.name.stringValue,
      {
        eff: d.fields.effectiveActive.booleanValue ?? false,
        arch: d.fields.archived.booleanValue ?? false,
      },
    ]),
  );

await openHikam(admin);
await tap(admin, 'course-archive');
// Asked first: a tap on Archive alone changes nothing.
await admin.getByTestId('course-archive-confirm').waitFor({ timeout: 10000 });
check('Archive asks before it closes a course', (await courseState())['Hikam Foundations'].eff === true);
await tap(admin, 'course-archive-confirm');
await admin.waitForTimeout(2500);
let s = await courseState();
check(
  'archiving one course leaves the other alone',
  s['Hikam Foundations'].eff === false && s['Arabic I'].eff === true,
  JSON.stringify(s),
);
// The cohort's page keeps the running course in view and folds the archived
// one into a closed section at the bottom.
await goHome(admin, 0);
await tap(admin, 'tab-courses');
await tap(admin, 'cohort-open-Autumn 2026');
await admin.getByTestId('course-open-Arabic I').waitFor({ timeout: 20000 });
const foldedAway = !(await shows(admin, 'course-open-Hikam Foundations'));
await tap(admin, 'courses-archived');
await admin.getByTestId('course-open-Hikam Foundations').filter({ visible: true }).first().waitFor({ timeout: 10000 });
check(
  'an archived course waits, closed, under Archived on its cohort’s page',
  foldedAway && (await shows(admin, 'course-open-Hikam Foundations')),
);
// The student's side of an archive with listening off: a recording they had
// COMPLETED stays under Completed — done is done, and only an open grant is
// filed under Archived. (An open grant on an archived class is the seeded
// world's job; nobody here holds one at this point.)
await goHome(student);
const doneAfterArchive = student.getByTestId('group-done');
await doneAfterArchive.waitFor({ timeout: 10000 });
check(
  'archiving the course leaves a completed recording under Completed, not Archived',
  (await doneAfterArchive.getByTestId('task-Session 1').isVisible()) &&
    (await student.getByTestId('group-archived').count()) === 0,
);

// cohort-archive lives INSIDE the cohort now, mirroring a course: the list is a
// list, and the settings are on the thing they belong to.
await goHome(admin, 0);
await tap(admin, 'tab-courses');
await tap(admin, 'cohort-open-Autumn 2026');
await tap(admin, 'cohort-archive');
await tap(admin, 'cohort-archive-confirm');
await admin.waitForTimeout(3000);
s = await courseState();
check(
  'archiving the cohort deactivates every course',
  s['Hikam Foundations'].eff === false && s['Arabic I'].eff === false,
  JSON.stringify(s),
);
check(
  'the cascade does NOT write a course\'s own archived flag',
  s['Arabic I'].arch === false,
  JSON.stringify(s),
);
await shot(admin, '19-cohort-archived');

// Still on the cohort's own screen, which now reads the cohort LIVE — so the
// button has already flipped to Reactivate without a reload. Tapping the same
// testID twice is the assertion that it did.
await tap(admin, 'cohort-archive');
await tap(admin, 'cohort-archive-confirm');
await admin.waitForTimeout(3000);
s = await courseState();
check(
  'reactivating restores each course to its OWN state',
  s['Arabic I'].eff === true && s['Hikam Foundations'].eff === false,
  JSON.stringify(s),
);

// ------------------------------------ an archived course is not offered --
// Hikam Foundations is archived at this point (the cascade block above left it
// so) and Arabic I is live. A new student is enrolled into something that is
// running, so the create sheet offers only the live course.
await goHome(admin, 0);
await tap(admin, 'tab-people');
await tap(admin, 'students-add');
await admin.getByTestId('enrol-in-Arabic I').waitFor({ timeout: 20000 });
check(
  'the create-student sheet offers the live course and not the archived one',
  (await admin.getByTestId('enrol-in-Arabic I').count()) === 1 &&
    (await admin.getByTestId('enrol-in-Hikam Foundations').count()) === 0,
);
await admin.getByText('Cancel', { exact: true }).filter({ visible: true }).first().click();
await admin.waitForTimeout(800);

// ------------------------------------------------------- the student's page --
// Everything about one student in one place. The courses list is the part worth
// asserting: it is a single studentUid query for an ADMIN, which only the
// zero-read admin arm of the enrollments rule permits (a manager walks their own
// courses instead — rules.structure.test.ts owns that boundary).
console.log('\nStudent page');
await goHome(admin, 0);
await tap(admin, 'tab-people');
await tap(admin, 'student-open-bilal@example.com');
await admin.getByTestId('student-course-open-Hikam Foundations').waitFor({ timeout: 20000 });
const stuPage = (await bodyText(admin)).toLowerCase();
check('the student page names the student and their address', stuPage.includes('bilal khan') && stuPage.includes('bilal@example.com'));
check('it lists the courses they are enrolled in', stuPage.includes('hikam foundations'));
await shot(admin, '20-student-page');

await tap(admin, 'student-course-open-Hikam Foundations');
// The student page already says both names; only the ledger has its export.
await admin.getByTestId('student-ledger-profile').waitFor({ timeout: 10000 });
check(
  'tapping a course opens THAT student\'s progress for it',
  (await screenTitle(admin)) === 'Bilal Khan' &&
    /hikam foundations/i.test(await bodyText(admin)),
);

/*
 * DISABLED WHILE SIGNED IN IS TOLD SO. The page used to drop to an empty
 * sign-in form, with nothing said until the next sign-in attempt. Bilal is
 * signed in on a page of his own as he is disabled.
 */
const bilalOpen = await newSession('bilal-disabled-while-in');
await bilalOpen.getByTestId('signin-email').fill('bilal@example.com');
await bilalOpen.getByTestId('signin-password').fill('BilalPass123!');
await tap(bilalOpen, 'signin-student');
await bilalOpen.getByTestId('tab-classes').waitFor({ timeout: 30000 });
let bilalLoads = 0;
bilalOpen.on('load', () => bilalLoads++);

// Disabling moves them into a section that is CLOSED, and closed means
// unmounted: the row must be unreachable until the section is expanded.
await goHome(admin, 0);
await tap(admin, 'tab-people');
await tap(admin, 'student-open-bilal@example.com');
await tap(admin, 'student-actions');
await tap(admin, 'student-access');
// His page says so, then empties its cache and starts again: what it says and
// keeps is read once it has.
await until(() => bilalLoads, (loads) => loads >= 1, 30000);
const toldDisabled = await bilalOpen
  .getByText('That account has been disabled', { exact: false })
  .first()
  .waitFor({ timeout: 30000 })
  .then(() => true, () => false);
check('a student disabled while signed in is told so on the sign-in screen', toldDisabled);
/*
 * AND THE BROWSER KEEPS NOTHING OF THEM. Ended without Sign out, the cache
 * stayed: on an office PC, everything the session had read. The page is
 * started again on an emptied cache, as at Sign out, and still says why.
 */
const bilalCache = await bilalOpen.evaluate(async () => {
  const dbs = await indexedDB.databases();
  const name = dbs.map((d) => d.name).find((n) => n?.startsWith('firestore/'));
  if (!name) return 0;
  return new Promise((resolve) => {
    const open = indexedDB.open(name);
    open.onsuccess = () => {
      const store = open.result.objectStoreNames.contains('remoteDocumentsV14') ? 'remoteDocumentsV14' : null;
      if (!store) return resolve(-2);
      const count = open.result.transaction(store).objectStore(store).count();
      count.onsuccess = () => resolve(count.result);
      count.onerror = () => resolve(-1);
    };
    open.onerror = () => resolve(-1);
  });
});
check(
  'the page of a student disabled while signed in starts again with nothing of theirs cached',
  bilalLoads >= 1 && bilalCache === 0,
  JSON.stringify({ bilalLoads, bilalCache }),
);
await bilalOpen.context().close();
await goHome(admin, 0);
await tap(admin, 'tab-people');
// The Disabled section appears only once somebody is in it — that is the
// change landing; a count of zero on a list that has not loaded proves nothing.
await admin.getByTestId('students-disabled').waitFor({ timeout: 10000 });
check(
  'a disabled student leaves the main list',
  (await admin.getByTestId('student-open-bilal@example.com').count()) === 0,
);
await tap(admin, 'students-disabled');
await admin.getByTestId('student-open-bilal@example.com').waitFor({ timeout: 10000 });
check(
  '…and is found by expanding Disabled',
  await shows(admin, 'student-open-bilal@example.com'),
);
await shot(admin, '20b-students-disabled');

// Put them back, so the audit assertions below read a tidy end state.
await tap(admin, 'student-open-bilal@example.com');
await tap(admin, 'student-actions');
await tap(admin, 'student-access');
await until(
  async () => (await readCollection('students')).find((d) => d.fields.email?.stringValue === 'bilal@example.com')?.fields.status?.stringValue,
  (status) => status === 'active',
);

// The MANAGER's view of the same page reads every course the student is in,
// as an admin's does. A denial here is an empty section, not an error — so
// assert the course actually appears.
await goHome(mgr, 0);
await tap(mgr, 'tab-people');
await tap(mgr, 'student-open-fatima@example.com');
const mgrStudent = await until(
  async () => (await bodyText(mgr)).toLowerCase(),
  (text) => text.includes('fatima ahmed') && text.includes('hikam foundations'),
);
check('a manager can open a student page', mgrStudent.includes('fatima ahmed'));
check(
  'it lists the courses the student is in',
  mgrStudent.includes('hikam foundations'),
);
await shot(mgr, '20c-student-page-manager');
// COUNTED WITH THE MENU OPEN: closed, both are unmounted, and "no disable
// control" would hold for a menu that offered it.
await tap(mgr, 'student-actions');
await mgr.getByTestId('student-resend').waitFor({ timeout: 10000 });
check(
  'the admin-only disable control is absent for them',
  (await mgr.getByTestId('student-access').count()) === 0,
);
check(
  'resending a password link is still theirs to do',
  (await mgr.getByTestId('student-resend').count()) === 1,
);
await closeSheet(mgr);

// A student in no course at all: the page says so, and a refused read would
// leave the same empty section, so assert the absence of the banner too.
await goHome(admin, 0);
await tap(admin, 'tab-people');
await tap(admin, 'students-add');
await admin.getByTestId('student-name').fill('Zayd Noor');
await admin.getByTestId('student-email').fill('zayd@example.com');
await tap(admin, 'student-create');
await admin.getByTestId('student-open-zayd@example.com').waitFor({ timeout: 20000 });

await goHome(mgr, 0);
await tap(mgr, 'tab-people');
await tap(mgr, 'student-open-zayd@example.com');
await mgr.waitForTimeout(3500);
const mgrNoMatch = (await bodyText(mgr)).toLowerCase();
check(
  'a student in no course says so, rather than showing a bare heading',
  mgrNoMatch.includes('not enrolled in any course yet'),
);
check(
  'and answers it without a permission denial',
  !mgrNoMatch.includes('live data error'),
);
// Nor may they send this student a password link: not in a course of theirs,
// and not of their making. Sampled with the menu open and settled.
await tap(mgr, 'student-actions');
await mgr.getByTestId('student-export-workbook').filter({ visible: true }).first().waitFor({ timeout: 10000 });
check(
  'a manager is not offered a password link for a student outside their courses',
  (await mgr.getByTestId('student-resend').count()) === 0,
);
await closeSheet(mgr);

/*
 * DELETING AN ACCOUNT, the second of two decisions: offered only once the
 * account is disabled. Zayd's sign-in and address go; his name stays, under
 * Deleted, with nothing left to do to him but read his record.
 */
await goHome(admin, 0);
await tap(admin, 'tab-people');
await tap(admin, 'student-open-zayd@example.com');
await tap(admin, 'student-actions');
const deleteWhileActive = await admin.getByTestId('student-delete').count();
await tap(admin, 'student-access');
await admin.getByTestId('student-actions').filter({ visible: true }).first().waitFor({ timeout: 10000 });
// The page runs one action at a time, and the disabling callable is still
// answering after the account reads as disabled: a delete pressed then is
// dropped. Nothing on the page shows when it has answered.
await admin.waitForTimeout(2500);
await tap(admin, 'student-actions');
await tap(admin, 'student-delete');
await tap(admin, 'student-delete-confirm');
const zaydDoc = await until(
  async () =>
    (await readCollection('students')).find(
      (d) => d.fields.displayName?.stringValue === 'Zayd Noor' && d.fields.status?.stringValue === 'deleted',
    ),
  (found) => !!found,
  20000,
);
const zaydUid = zaydDoc?.name.split('/').pop();
const zaydLookup = await fetch(`${AUTH}/identitytoolkit.googleapis.com/v1/projects/${EMULATOR_PROJECT_ID}/accounts:lookup`, {
  method: 'POST',
  headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
  body: JSON.stringify({ localId: [zaydUid ?? 'none'] }),
}).then((r) => r.json());
check(
  'a disabled student can be deleted: no sign-in, no address, the name kept',
  deleteWhileActive === 0 && !!zaydDoc && 'nullValue' in (zaydDoc.fields.email ?? {}) && !(zaydLookup.users ?? []).length,
  JSON.stringify({ deleteWhileActive, email: zaydDoc?.fields.email, users: zaydLookup.users?.length ?? 0 }),
);
await admin.getByText('deleted', { exact: true }).first().waitFor({ timeout: 10000 }).catch(() => {});
await shot(admin, '20c-student-deleted');
await tap(admin, 'student-actions');
check(
  'their page shows no address, and offers their record and nothing else',
  !(await showsText(admin, 'zayd@example.com')) &&
    (await shows(admin, 'student-export-workbook')) &&
    (await admin.getByTestId('student-access').count()) === 0 &&
    (await admin.getByTestId('student-resend').count()) === 0 &&
    (await admin.getByTestId('student-delete').count()) === 0,
);
await closeSheet(admin);
await goHome(admin, 0);
await tap(admin, 'tab-people');
await tap(admin, 'students-deleted');
check('…and is listed under Deleted', await shows(admin, `student-open-${zaydUid}`));

// ------------------------------------------------- roster removal confirms --
// The row opens the student's progress, so the × beside it must not remove
// anyone on a single tap.
await openHikam(admin);
await tap(admin, 'roster-remove-bilal@example.com');
await admin.getByTestId('roster-remove-confirm-bilal@example.com').waitFor({ timeout: 10000 });
check(
  'the roster × asks before removing',
  await shows(admin, 'roster-remove-confirm-bilal@example.com'),
);
await admin.getByText('Cancel', { exact: false }).filter({ visible: true }).first().click();
await admin.waitForTimeout(1500);
const stillEnrolled = (await readCollection('enrollments')).filter(
  (e) => e.fields.active?.booleanValue === true,
).length;
await tap(admin, 'roster-remove-bilal@example.com');
await tap(admin, 'roster-remove-confirm-bilal@example.com');
// Not a poll on the enrolment: the removing callable still has the student's
// grants to switch off after it writes, and the page runs one action at a
// time, so the + below, pressed before it answers, would be dropped. Nothing on
// the page shows when it has answered.
await admin.waitForTimeout(2500);
const afterRemove = (await readCollection('enrollments')).filter(
  (e) => e.fields.active?.booleanValue === true,
).length;
check(
  'cancelling keeps the enrolment, confirming ends it',
  afterRemove === stillEnrolled - 1,
  `${stillEnrolled} → ${afterRemove}`,
);

// "…and you can add them back", the confirmation says — from the roster's +.
// The picker STAYS OPEN for several, and offers only who is not already in.
await tap(admin, 'roster-add');
await admin.getByTestId('enrol-bilal@example.com').waitFor({ timeout: 10000 });
check(
  "the roster's + offers the student just removed, and not one still enrolled",
  (await shows(admin, 'enrol-bilal@example.com')) && (await admin.getByTestId('enrol-fatima@example.com').count()) === 0,
);
await tap(admin, 'enrol-bilal@example.com');
await admin.getByTestId('enrol-bilal@example.com').waitFor({ state: 'detached', timeout: 20000 }).catch(() => {});
const afterAdd = (await readCollection('enrollments')).filter((e) => e.fields.active?.booleanValue === true).length;
check(
  'a student added from the + is enrolled, and the picker stays open for the next',
  afterAdd === stillEnrolled && (await shows(admin, 'sheet-panel')),
  `${afterRemove} → ${afterAdd}`,
);
await closeSheet(admin);
await admin.getByTestId('student-ledger-bilal@example.com').waitFor({ timeout: 10000 });
// Removed again, so the run goes on from the state it was written against.
await tap(admin, 'roster-remove-bilal@example.com');
await tap(admin, 'roster-remove-confirm-bilal@example.com');
await admin.getByTestId('student-ledger-bilal@example.com').waitFor({ state: 'detached', timeout: 20000 });

console.log('\nUp to the course');
// The header's Back arrow returns where you CAME FROM, which two screens into a
// course is the list you came through. The course name in the subtitle is the
// way to the course itself — and from a screen opened by URL there is nothing
// below it in the stack to go back to at all, so this is the only way back to
// the COURSE — the bar is still there, but it starts you over at a tab root.
await openHikam(admin);
await tap(admin, 'nav-sessions');
await tap(admin, 'session-open-Session 1');
const sessionUrl = admin.url();
const COURSE_PATH = /^\/courses\/[^/]+$/;
const onCourse = (page) => {
  const p = new URL(page.url()).pathname;
  return COURSE_PATH.test(p) ? p : `NOT the course page: ${p}`;
};
// Named per screen, not one shared id: react-navigation keeps the screen below
// mounted, so a bare `up-to-course` matches the one on Sessions as well.
await tap(admin, 'up-to-course-from-session');
await admin.waitForURL((u) => COURSE_PATH.test(u.pathname), { timeout: 15000 }).catch(() => {});
check(
  'the course name on a session leads to the course',
  onCourse(admin).startsWith('/courses/'),
  onCourse(admin),
);

// The case that has no Back at all — no header arrow, only the bar: a session
// opened straight from its URL has nothing beneath it in the stack, so the
// header draws no back arrow. That is the whole reason this link exists rather
// than leaning on Back.
await admin.goto(sessionUrl, { waitUntil: 'domcontentloaded' });
await tap(admin, 'up-to-course-from-session');
await admin.waitForURL((u) => COURSE_PATH.test(u.pathname), { timeout: 15000 }).catch(() => {});
check(
  '…including from a session opened cold by URL, which has no Back',
  onCourse(admin).startsWith('/courses/'),
  onCourse(admin),
);

await openHikam(admin);
await tap(admin, 'nav-attendance');
await tap(admin, 'up-to-course-from-attendance');
await admin.waitForURL((u) => COURSE_PATH.test(u.pathname), { timeout: 15000 }).catch(() => {});
check('and the same from the attendance report', onCourse(admin).startsWith('/courses/'), onCourse(admin));

console.log('\nRole boundaries');
// A URL is an ADDRESS, so a signed-in student can ask for a staff screen and a
// manager for a student one. Nobody types these — a browser tab outlives the
// person signed into it, so a shared device restores the last URL under the next
// account. While one navigator held every screen, both populations got the
// other's screen fully rendered, every query beneath it denied.
//
// The rules held, so the check is not about a leak: it is that the WRONG SCREEN
// rendered at all, and that the denials underneath it are what reached Sentry.
const staffSession = (await readCollection('sessions'))[0];
const staffPath =
  `${WEB}courses/${staffSession.fields.courseId.stringValue}` +
  `/sessions/${staffSession.name.split('/').pop()}`;

await student.goto(staffPath, { waitUntil: 'domcontentloaded' });
await student.waitForTimeout(3500);
const stuOnStaffUrl = (await bodyText(student)).toLowerCase();
check(
  'a student asking for a staff URL gets their OWN home, not the staff screen',
  // The negative has to name something ONLY SessionDetailScreen renders. It was
  // "listen by" for a while, which the student's own home also prints on every
  // open task — so the check passed on the accident that this student's one
  // grant was already complete, and any open assignment added above here would
  // have failed it for a reason unrelated to routing.
  (await screenTitle(student)) === 'To do' && !stuOnStaffUrl.includes('excused students have until'),
);
check('…so nothing on it is denied', !stuOnStaffUrl.includes('live data error'));

await mgr.goto(`${WEB}my-classes`, { waitUntil: 'domcontentloaded' });
await mgr.waitForTimeout(3500);
const mgrOnStudentUrl = (await bodyText(mgr)).toLowerCase();
check(
  'a manager asking for a student URL gets their own home too',
  // Their home is the work queue, and `Today` is a staff-only word — it is the
  // heading and the first tab. `library` pins the staff bar alongside it, so
  // this cannot pass on a student screen that happened to say "today".
  mgrOnStudentUrl.includes('today') &&
    mgrOnStudentUrl.includes('library') &&
    !mgrOnStudentUrl.includes('your attendance'),
  mgrOnStudentUrl.replace(/\n+/g, ' | ').slice(0, 200),
);
check('…so nothing on it is denied', !mgrOnStudentUrl.includes('live data error'));

// --------------------------------------------------- the deadline closes access --
console.log('\nThe deadline');
// Reactivate Hikam first (the archive-cascade block left it off). An archived
// course refuses playback for its own reason, which would mask the one under
// test — with it active, the DUE DATE is the only thing left standing between
// the student and the audio.
await openHikam(admin);
await tap(admin, 'course-archive');
await tap(admin, 'course-archive-confirm');
await admin.waitForTimeout(2500);

/*
 * THE CONTROL FOR THE "not playable once missed" CHECK BELOW, taken here while
 * the card is still open. Same student, same card, same accessible name — so
 * the zero this run later asserts is a zero the query would have seen as a one.
 */
const PLAYABLE = 'Play Session 1';
await goHome(student);
await student.getByTestId('task-Session 1').waitFor({ timeout: 20000 });
const playableBefore = await student.getByRole('button', { name: PLAYABLE }).count();

// Push Session 1's due date into the past, OUT OF BAND: no callable will write
// one, because a deadline may only become past by the passage of time. The real
// onSessionWritten trigger still fires, so the date flows down to the grants
// exactly as it would on the morning after.
/*
 * A RECORDING PLAYING WHEN ITS DAY ENDS PLAYS ON; ONE PAUSED DOES NOT. It
 * stopped mid-sentence at midnight; it now plays to the end of the part, says
 * it has closed, and once it stops it cannot be started again. One paused
 * before midnight was started again after it. A browser clock runs across a
 * real midnight on the session's due date: moving the date into the past
 * under a playing recording is not the same thing, and no longer plays on.
 */
const dueToday = todayInZone(INSTITUTE_TIMEZONE);
const sessDoc = (await readCollection('sessions'))[0];
const sessId = sessDoc.name.split('/').pop();
await patchField('sessions', sessId, 'dueDate', dueToday);
// onSessionWritten carries the date down to the session's grants.
await until(activeAssignments, (grants) => grants.length > 0 && grants.every((a) => a.fields.dueDate?.stringValue === dueToday), 30000);
/** The instant `HH:MM:SS` falls on the due date in the institute's zone. */
const atInstitute = (hms) => {
  const asUtc = new Date(`${dueToday}T${hms}Z`);
  const zoned = Date.parse(asUtc.toLocaleString('en-US', { timeZone: INSTITUTE_TIMEZONE }));
  const utc = Date.parse(asUtc.toLocaleString('en-US', { timeZone: 'UTC' }));
  return new Date(asUtc.getTime() - (zoned - utc));
};
async function lateNight() {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await ctx.clock.install({ time: atInstitute('23:59:35') });
  const page = await ctx.newPage();
  watchPage(page, 'late-night');
  await page.goto(WEB, { waitUntil: 'domcontentloaded' });
  await page.getByTestId('signin-email').fill('fatima@example.com');
  await page.getByTestId('signin-password').fill('StudentPass123!');
  await tap(page, 'signin-student');
  await page.locator('[data-testid="next-up-Session 1"], [data-testid="task-Session 1"]').filter({ visible: true }).first().click({ timeout: 30000 });
  await page.getByTestId('player-play').waitFor({ timeout: 25000 });
  await tap(page, 'player-play');
  await page.waitForTimeout(3000);
  return { ctx, page };
}
/**
 * Midnight passes in the page: its clock jumps to a second after, firing the
 * timers due on the way, as a laptop lid opened after midnight would. The
 * recording itself plays in real time throughout.
 */
const pastMidnight = async (page) => {
  const left = atInstitute('23:59:59').getTime() + 2000 - (await page.evaluate(() => Date.now()));
  if (left > 0) await page.clock.fastForward(left);
  await page.waitForFunction((day) => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' }) > day, dueToday, { timeout: 60000, polling: 1000 });
};
// Playing as midnight passes: plays on, says so, and closes once it stops.
const playing = await lateNight();
await pastMidnight(playing.page);
const saysPlaysOn = await playing.page
  .getByText('This part plays on to its end', { exact: false })
  .filter({ visible: true })
  .first()
  .waitFor({ timeout: 15000 })
  .then(() => true, () => false);
// Still the excused recording while it finishes: its completion control, never
// "optional, nothing to mark".
const playOnMark = (await playing.page.getByTestId('mark-complete').count()) + (await playing.page.getByTestId('mark-incomplete').count());
const playOnOptional = await playing.page.getByTestId('optional-completion').count();
check('playing on past its midnight, a required recording is never called optional', playOnMark > 0 && playOnOptional === 0, JSON.stringify({ playOnMark, playOnOptional }));
/*
 * OPENED AGAIN DURING THE PLAY-ON, the player is the play-on's. It kept its
 * own memory of the window it had seen open, so a player opened after
 * midnight had seen none, and drew "closed" over the audio still playing,
 * with nothing on screen to stop it.
 */
await tap(playing.page, 'tab-classes');
await playing.page.getByTestId('mini-player').waitFor({ timeout: 15000 });
await tap(playing.page, 'mini-player-open');
const reopenedPlaysOn = await playing.page
  .getByText('This part plays on to its end', { exact: false })
  .filter({ visible: true })
  .first()
  .waitFor({ timeout: 15000 })
  .then(() => true, () => false);
const reopenedClosed = await playing.page.getByText(`This recording closed on ${dueToday}`, { exact: false }).count();
const reopenedMark = (await playing.page.getByTestId('mark-complete').count()) + (await playing.page.getByTestId('mark-incomplete').count());
check(
  'a player opened again during the play-on plays on, with its transport and Mark complete',
  reopenedPlaysOn && reopenedClosed === 0 && reopenedMark > 0 && (await shows(playing.page, 'player-play')),
  JSON.stringify({ reopenedPlaysOn, reopenedClosed, reopenedMark }),
);
const playOnFrom = await elapsedSeconds(playing.page);
await playing.page.waitForTimeout(3000);
const playOnTo = await elapsedSeconds(playing.page);
await tap(playing.page, 'player-play'); // pause: the end of it
const closesOnStop = await playing.page
  .getByText(`This recording closed on ${dueToday}`, { exact: false })
  .filter({ visible: true })
  .first()
  .waitFor({ timeout: 15000 })
  .then(() => true, () => false);
check(
  'a recording playing when its day ends plays on, says so, and closes once it stops',
  saysPlaysOn && playOnTo >= playOnFrom + 2 && closesOnStop,
  JSON.stringify({ saysPlaysOn, playOnFrom, playOnTo, closesOnStop }),
);
await playing.ctx.close();
// Paused before midnight: closed after it, with nothing to start it again.
const paused = await lateNight();
await tap(paused.page, 'player-play'); // pause before midnight
await pastMidnight(paused.page);
const closedWhilePaused = await paused.page
  .getByText(`This recording closed on ${dueToday}`, { exact: false })
  .filter({ visible: true })
  .first()
  .waitFor({ timeout: 15000 })
  .then(() => true, () => false);
check(
  'a recording paused before its day ends is closed after it, with no Play to start it again',
  closedWhilePaused && (await paused.page.getByTestId('player-play').filter({ visible: true }).count()) === 0,
);
await paused.ctx.close();
// And now well past, for the checks that follow.
await patchField('sessions', sessId, 'dueDate', '2020-01-01');
// A FLOOR AS WELL AS A PREDICATE. `[].every()` is true, so if the reconcile
// deactivated every grant instead of re-dating it — the regression this names —
// an empty array would have read as a pass.
const dated = await until(activeAssignments, (grants) => grants.length > 0 && grants.every((a) => a.fields.dueDate?.stringValue === '2020-01-01'), 30000);
check(
  'the past due date reaches every grant on the session',
  dated.length > 0 && dated.every((a) => a.fields.dueDate?.stringValue === '2020-01-01'),
  `${dated.length} active grant(s)`,
);

// Fatima completed hers in time, so it must NOT be recast as missed. Completion
// is checked before the deadline — telling someone who did the work that they
// missed it would be both wrong and the tone the brief rules out.
await goHome(student);
await student.getByTestId('task-Session 1').waitFor({ timeout: 20000 });
const doneHome = await bodyText(student);
// Case-insensitive: innerText returns RENDERED text, and the group label is
// uppercased by CSS — so /Missed/ would silently never match and this would pass
// for the wrong reason.
check(
  'a completed recording is never recast as missed, however far past due',
  /completed/i.test(doneHome) && !/missed/i.test(doneHome),
  doneHome.replace(/\n+/g, ' | ').slice(0, 200),
);

// THE BOUNDARY IS THE SERVER, not a hidden button — asserted against the real
// callable rather than through the UI, because the screen now refuses first and
// would hide a server that had quietly stopped checking.
const recDoc = (await readCollection('recordings'))[0];
const recId = recDoc.name.split('/').pop();
// The recording's one file: a request that names none is refused for that
// reason instead, and the check below would pass on the wrong refusal.
const itemId = Object.keys(recDoc.fields.media.mapValue.fields)[0];
const stuToken = await (
  await fetch(`${AUTH}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=fake-api-key`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: 'fatima@example.com',
      password: 'StudentPass123!',
      returnSecureToken: true,
    }),
  })
).json();
const mint = await fetch(`${FN}/getPlaybackUrl`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${stuToken.idToken}` },
  body: JSON.stringify({ data: { recordingId: recId, itemId } }),
});
const mintBody = await mint.text();
check(
  'getPlaybackUrl REFUSES a recording whose due date has passed',
  mint.status >= 400 && /due date/i.test(mintBody),
  `${mint.status} ${mintBody.slice(0, 160)}`,
);

// And the screen says so too, without drawing a transport nobody can use.
await tap(student, 'task-Session 1');
await sawText(student, 'This recording closed on 2020-01-01', 30000);
check(
  'the player states the closure and offers no transport',
  (await student.getByTestId('player-play').count()) === 0,
);
await shot(student, '24-past-due-player');

// Unmark it out of band, so the same grant is now incomplete AND past its
// deadline — the completion control is behind the closed gate, deliberately.
await patchField('completions', `${stuToken.localId}_${recId}`, 'completed', false, 'booleanValue');
await goHome(student, 0);
await student.getByTestId('task-Session 1').waitFor({ timeout: 20000 });
const missedHome = await until(
  () => bodyText(student),
  (text) => /missed/i.test(text) && /Closed 2020-01-01/.test(text),
);
check(
  'a grant past its due date reads as Missed, with the date it closed',
  /missed/i.test(missedHome) && /Closed 2020-01-01/.test(missedHome),
  missedHome.replace(/\n+/g, ' | ').slice(0, 220),
);
/*
 * Not a button: the server would refuse anyway, and a card that looks tappable
 * and then errors reads as a fault in the app rather than a deadline missed.
 *
 * AGAINST A CONTROL TAKEN WHILE THE SAME CARD WAS OPEN (`playableBefore`, above
 * the deadline change). A count of zero is also what a query looking at nothing
 * returns, and the name is hand-copied from `StudentHomeScreen` — so renaming
 * that label as ordinary a11y copy would make this permanently vacuous and
 * permanently green. Having seen the button on this very card is the only thing
 * that proves the query can find one.
 */
check(
  'the check above can see a play control at all (it saw this one open)',
  playableBefore === 1,
  `${playableBefore} play control(s) while the card was open`,
);
check(
  'a missed card is not offered as something to play',
  (await student.getByRole('button', { name: PLAYABLE }).count()) === 0,
);
await shot(student, '25-missed');

// MISSED, THEN GIVEN: a teacher gives the recording to the excused student who
// missed it. It is open again under Optional, the Missed row stands beside it,
// the player says listening now changes nothing, and Mark complete never
// appears. Then taken back, so the term's archive below finds nobody able to
// play it, as it would have.
await openHikam(admin);
await tap(admin, 'nav-sessions');
await tap(admin, 'session-open-Session 1');
await tap(admin, 'recording-ledger');
await tap(admin, 'given-add');
await tap(admin, 'give-pick-Fatima Ahmed');
await tap(admin, 'give-submit');
check('an excused student who missed it can be given it', await seesText(admin, 'Given to Fatima Ahmed until'));
await closeSheet(admin);
await goHome(student, 0);
await student.getByTestId('optional-Session 1').filter({ visible: true }).first().waitFor({ timeout: 25000 });
const missedAndGiven = await until(
  () => bodyText(student),
  (text) => /missed/i.test(text) && /Closed 2020-01-01/.test(text) && /Open again until/.test(text),
);
check(
  'Missed stays Missed, and the recording is open again under Optional',
  /missed/i.test(missedAndGiven) && /Closed 2020-01-01/.test(missedAndGiven) && /Open again until/.test(missedAndGiven),
  missedAndGiven.replace(/\n+/g, ' | ').slice(0, 240),
);
await tap(student, 'optional-Session 1');
await student.getByTestId('player-play').waitFor({ timeout: 25000 });
check(
  // Session 1 carries a video by now, so it is watched.
  'the player says the watch-by date has gone and the record stands',
  (await until(() => bodyText(student), (text) => /Its watch-by date was 2020-01-01\. Watching now does not change your record\./.test(text)))
    .includes('Its watch-by date was 2020-01-01. Watching now does not change your record.'),
);
await student.waitForTimeout(3000);
check('Mark complete never appeared for a recording missed and then given', (await student.evaluate(() => window.__marks)) === 0);
// Archive after the listen-by date, while she can play it given: it asks,
// and says publishing again needs the date moved first.
await openHikam(admin);
await tap(admin, 'nav-sessions');
await tap(admin, 'session-open-Session 1');
await tap(admin, 'recording-actions');
await tap(admin, 'recording-archived');
check(
  'Archive after the listen-by date asks, and says what publishing again needs',
  await seesText(admin, 'It closes now for 1 student who can play it. To publish it again, first move its listen-by date forward, which reopens it to the students you excused.'),
);
await admin.getByRole('button', { name: 'Cancel' }).filter({ visible: true }).first().click();
await tap(admin, 'recording-ledger');
await tap(admin, 'given-edit-Fatima Ahmed');
await tap(admin, 'given-takeback-Fatima Ahmed');
await tap(admin, 'given-takeback-confirm-Fatima Ahmed');
check('and it is taken back', (await until(() => readCollection('givenRecordings'), (docs) => docs.length === 0)).length === 0);

// ------------------------------------------ the record survives the archive --
console.log('\nThe archive keeps the record');
/*
 * Archiving the recording is how a term ends, and it switches every grant
 * off. The ledger read active grants alone, so the term's record — who
 * listened, who missed — rendered as `Required 0 / Missed 0` over a sentence
 * about every grant having lapsed, from the moment it was filed. Fatima
 * missed this one (above) and Bilal was overridden complete; both facts have
 * to survive.
 */
await openHikam(admin);
await tap(admin, 'nav-sessions');
await tap(admin, 'session-open-Session 1');
await tap(admin, 'recording-actions');
await tap(admin, 'recording-archived');
// Archived shows Publish as its only move, which is what says the write landed.
await admin.getByTestId('recording-published').waitFor({ timeout: 20000 });
// Delete waits in the same menu, and its confirmation takes the card over —
// the menu beside it included: while "delete permanently?" is open, nothing
// else on the recording can be acted on.
await tap(admin, 'recording-actions');
await tap(admin, 'recording-delete');
await admin.getByTestId('recording-delete-confirm').waitFor({ timeout: 10000 });
check(
  'deleting from the menu asks first, and nothing else on the recording works meanwhile',
  (await shows(admin, 'recording-delete-confirm')) &&
    (await admin.getByTestId('recording-actions').getAttribute('aria-disabled')) === 'true' &&
    (await admin.getByTestId('recording-published').count()) === 0,
);
await admin.getByText('Cancel', { exact: true }).filter({ visible: true }).first().click();
await admin.getByTestId('recording-published').waitFor({ timeout: 10000 });
check(
  'an archived recording still offers its listening progress',
  await shows(admin, 'recording-ledger'),
);
await tap(admin, 'recording-ledger');
await admin.getByTestId('ledger-filter-all').waitFor({ timeout: 10000 });
await tap(admin, 'ledger-filter-all');
await admin.getByTestId('ledger-row-Fatima Ahmed').waitFor({ timeout: 10000 });
check(
  'the archived ledger still lists the accountable roster, as it stood when it closed',
  (await shows(admin, 'ledger-row-Fatima Ahmed')) && (await shows(admin, 'ledger-row-Bilal Khan')),
);
check(
  'a miss stays a miss after the archive, and an override stays an override',
  (await admin.getByTestId('ledger-row-Fatima Ahmed').filter({ hasText: 'Missed' }).count()) === 1 &&
    (await admin.getByTestId('ledger-row-Bilal Khan').filter({ hasText: 'Completed (override)' }).count()) === 1,
);
check(
  'the archived ledger does not claim every grant has lapsed',
  !/every grant from this session has lapsed/.test(await bodyText(admin)),
);
await shot(admin, '25b-archived-ledger');

// -------------------------------------------------------------- workbooks --
console.log('\nThe two workbooks');
/*
 * ONE FILE PER COURSE, ONE PER STUDENT, read back cell by cell. The file is
 * what a teacher opens in Excel weeks later, so what is asserted is what they
 * would read: the tab names, the header row, and one row each whose numbers
 * this run has already established on screen — Fatima missed Session 1's
 * deadline and Bilal was overridden complete. (Session 1's recording is
 * archived at this point, so it is withdrawn from the totals: the Sessions
 * tab says so, and the grids have no column for it.)
 */
const readDownload = async (page, testId, timeout = 30000) => {
  const [download] = await Promise.all([page.waitForEvent('download', { timeout }), tap(page, testId)]);
  return { name: download.suggestedFilename(), sheets: readXlsx(new Uint8Array(readFileSync(await download.path()))) };
};
const tabOf = (book, name) => book.sheets.find((s) => s.name === name);
const rowOf = (sheet, first, headerRows = 2) =>
  sheet.rows.slice(headerRows).find((r) => r[0] === first);

await openHikam(admin);
/*
 * AN EXPORT NEEDS THE SERVER. Offline it is refused, with a message that says
 * so, and nothing is saved from what the open screens have cached.
 *
 * THE TAP WAITS FOR THE SDK TO KNOW IT IS OFFLINE. `setOffline(true)` tells
 * the browser, not Firestore, which finds out only when a stream attempt
 * fails, a moment later and asynchronously. Until it has, a one-shot server
 * read of a query a screen already listens to is answered from that live,
 * already-synced view, and an export tapped straight after going offline is
 * built and saved. The SDK logs a `Listen ... transport errored` warning for
 * each failed attempt, and the first failure can leave it undecided between
 * online and offline, so the tap waits for the pair. The wait is registered
 * before going offline, because the warnings follow within milliseconds. If
 * they never come the tap goes ahead and the check says so.
 *
 * THE REFUSAL IS RACED AGAINST A DOWNLOAD. A file saved while offline is the
 * failure this check exists for; it is reported as soon as it is saved
 * instead of after the minute the refusal is otherwise given. That minute is
 * for a slow CI runner, and a screenshot is kept if the refusal still does
 * not show.
 */
const whenSdkOffline = (page, timeout = 15000) =>
  new Promise((resolve) => {
    let failedStreams = 0;
    const timer = setTimeout(() => finish(false), timeout);
    const onConsole = (message) => {
      const failed = message.type() === 'warning' && /RPC 'Listen' stream \S+ transport errored/.test(message.text());
      if (failed && (failedStreams += 1) === 2) finish(true);
    };
    function finish(noticed) {
      clearTimeout(timer);
      page.off('console', onConsole);
      resolve(noticed);
    }
    page.on('console', onConsole);
  });
const sdkNoticesOffline = whenSdkOffline(admin);
await admin.context().setOffline(true);
const sdkNoticedOffline = await sdkNoticesOffline;
let onDownload;
const savedWhileOffline = new Promise((resolve) => {
  onDownload = (download) => resolve(download.suggestedFilename());
  admin.on('download', onDownload);
});
await tap(admin, 'course-export');
const exportOutcome = await Promise.race([
  admin
    .getByText('An export needs a connection', { exact: false })
    .first()
    .waitFor({ timeout: 60000 })
    .then(() => 'refused', () => 'no refusal within 60 s'),
  savedWhileOffline.then((file) => `saved "${file}" while offline`),
]);
admin.off('download', onDownload);
const exportRefused = exportOutcome === 'refused';
if (!exportRefused) await shot(admin, '25c-export-offline-not-refused');
await admin.context().setOffline(false);
check(
  'an export taken offline says it needs a connection, rather than saving what was cached',
  exportRefused,
  exportRefused ? '' : `${exportOutcome}${sdkNoticedOffline ? '' : '; the SDK logged no offline stream failures within 15 s of going offline'}`,
);
/*
 * BACK ONLINE IS NOT RECONNECTED. Firestore reconnects in its own time, and an
 * export started before it has is refused again, rightly; on a slow CI runner
 * the first try after going online sometimes was. So try three times.
 */
let courseBook;
for (let attempt = 1; !courseBook; attempt += 1) {
  courseBook = await readDownload(admin, 'course-export', 20000).catch((error) => {
    if (attempt === 3) throw error;
    return null;
  });
}
check(
  'the course workbook is named for the course and the term',
  courseBook.name === 'Hikam Foundations — Autumn 2026.xlsx',
  courseBook.name,
);
check(
  'it has the nine tabs, Definitions last',
  courseBook.sheets.map((s) => s.name).join(',') ===
    'Summary,Students,Sessions,Register,Recordings,Detail,Assignments,Grades,Definitions',
  courseBook.sheets.map((s) => s.name).join(','),
);
/*
 * THE GRADE THIS RUN RETURNED, in the file: Fatima's "Hikma reflection" went
 * back with 9/10 on her own screen, and the teacher then sent the change to
 * 10/10. The Grades tab holds it as the number 10 under that assignment, and
 * the Assignments tab counts it returned.
 */
const gradesTab = tabOf(courseBook, 'Grades');
const cwCol = gradesTab.rows[1].findIndex((h) => h.startsWith(`${CW}\n`));
check(
  'the Grades tab holds the grade returned on screen, as a number, under its assignment',
  cwCol > 0 && rowOf(gradesTab, 'Fatima Ahmed')?.[cwCol] === '10' && /out of 10$/.test(gradesTab.rows[1][cwCol]),
  cwCol > 0 ? `${gradesTab.rows[1][cwCol]}: ${rowOf(gradesTab, 'Fatima Ahmed')?.[cwCol]}` : gradesTab.rows[1].join(' | '),
);
const assignmentsTab = tabOf(courseBook, 'Assignments');
const cwRow = rowOf(assignmentsTab, CW);
const returnedCol = assignmentsTab.rows[1].indexOf('Returned');
check('the Assignments tab counts it returned', !!cwRow && Number(cwRow[returnedCol]) >= 1, cwRow?.join(' | ') ?? 'no row');
const students = tabOf(courseBook, 'Students');
check(
  'the Students tab carries the grouped header',
  students.rows[0].includes('Attendance') && students.rows[1].slice(0, 5).join(',') === 'Student,Joined,Left,Status,Held',
  students.rows[1].join(','),
);
const bilal = rowOf(students, 'Bilal Khan');
const fatima = rowOf(students, 'Fatima Ahmed');
check('every student on the roster has a row', !!bilal && !!fatima);
const sessionsTab = tabOf(courseBook, 'Sessions');
const s1 = sessionsTab.rows.slice(2).find((r) => r[1] === 'Session 1');
check(
  'the archived recording is withdrawn from the totals and the Sessions tab says so',
  !!s1 && s1[6] === 'Archived' && /withdrawn/.test(s1[13] ?? ''),
  s1 ? s1.join(' | ') : 'no Session 1 row',
);
check(
  'the Definitions tab prints the vocabulary',
  tabOf(courseBook, 'Definitions').rows.some((r) => r[0] === 'Missed deadline'),
);

await goHome(admin, 0);
await tap(admin, 'tab-people');
await tap(admin, 'student-open-fatima@example.com');
await tap(admin, 'student-actions');
const studentBook = await readDownload(admin, 'student-export-workbook');
check(
  'the student workbook is named for the student',
  /^Fatima Ahmed — \d{4}-\d{2}-\d{2}\.xlsx$/.test(studentBook.name),
  studentBook.name,
);
check(
  'it has the seven tabs',
  studentBook.sheets.map((s) => s.name).join(',') === 'Summary,Courses,Sessions,Recordings,Assignments,History,Definitions',
  studentBook.sheets.map((s) => s.name).join(','),
);
const herHeads = tabOf(studentBook, 'Assignments').rows[0];
const herWork = tabOf(studentBook, 'Assignments').rows.slice(1).find((r) => r[herHeads.indexOf('Assignment')] === CW);
const her = (head) => herWork?.[herHeads.indexOf(head)];
check(
  'her Assignments tab has the work returned to her: the grade and the feedback she was given',
  her('Assignment') === CW && her('Where it stands') === 'Returned' && her('Grade') === '10' && her('Feedback') === 'Clear, and in your own words.',
  herWork?.join(' | ') ?? 'no row',
);
const courseRow = rowOf(tabOf(studentBook, 'Courses'), 'Hikam Foundations');
check('the Courses tab has a row for the course she is in', !!courseRow && courseRow[1] === 'Autumn 2026');
const historyRows = tabOf(studentBook, 'History').rows.slice(1);
check(
  'the History tab starts with her account, then her enrolment, as her page does',
  historyRows[0]?.[2] === 'Account created' && /Enrolled in Hikam Foundations/.test(historyRows[1]?.[2] ?? ''),
  historyRows.map((r) => r[2]).join(' | '),
);

// ------------------------------------------------------------ notifications --
console.log('\nNotifications');
// The FIRST document either population may write. `students` and `staffUsers`
// refuse self-writes because role and status ARE the security model there, so
// this is the one place the rules have to let a client through — worth driving
// end to end rather than trusting the rules test alone.
await goHome(student, 0);
await more(student, 'more-notifications');
await student.getByTestId('notify-lastDay').waitFor({ timeout: 20000 });
const notifyText = await bodyText(student);
check(
  'a student sees their own two switches and not the staff one',
  /A recording is ready for me/.test(notifyText) &&
    /Last day for a recording/.test(notifyText) &&
    !/Attendance still not taken/.test(notifyText),
);
check(
  'every switch starts ON — an absent document means nothing is turned off',
  (await student.getByTestId('notify-lastDay').getAttribute('aria-checked')) === 'true',
);

await tap(student, 'notify-lastDay');
const prefs = await until(
  () => readCollection('notifications'),
  (docs) => docs.length === 1 && docs[0].fields.lastDay?.booleanValue === false,
);
check(
  'turning one off writes it, and leaves the other alone',
  prefs.length === 1 &&
    prefs[0].fields.lastDay?.booleanValue === false &&
    prefs[0].fields.recordingReady === undefined,
  JSON.stringify(prefs[0]?.fields ?? {}),
);
check(
  'the switch reflects it without a reload',
  (await student.getByTestId('notify-lastDay').getAttribute('aria-checked')) === 'false',
);
await shot(student, '26-notifications');

await goHome(mgr, 0);
await more(mgr, 'more-notifications');
await mgr.getByTestId('notify-attendanceMissing').waitFor({ timeout: 20000 });
const mgrNotify = await bodyText(mgr);
check(
  'staff see the attendance reminder and not the student switches',
  /Attendance still not taken/.test(mgrNotify) && !/Last day for a recording/.test(mgrNotify),
);

/*
 * AND AN ADMIN WHO MANAGES NO CLASS IS OFFERED NOTHING.
 *
 * The one staff message is sent to a course's `managerUids`. An admin runs the
 * institute and is in none of them unless somebody put them there, so the switch
 * they used to see was a control whose only possible effect was to silence
 * something already silent — and turning it off would have looked like it had
 * worked. The screen says who the message goes to instead.
 */
await goHome(admin, 0);
await more(admin, 'more-notifications');
await admin.getByTestId('notify-none').waitFor({ timeout: 20000 });
const adminNotify = await bodyText(admin);
check(
  'an admin who manages no class is told where class messages go, not offered a dead switch',
  /not assigned to any class/i.test(adminNotify) &&
    !/Attendance still not taken/.test(adminNotify) &&
    (await admin.getByTestId('notify-attendanceMissing').count()) === 0,
);

// ------------------------------------------------------------------- help --
console.log('\nHelp');
/*
 * A STUDENT'S OWN FILMS; EVERY FILM FOR STAFF; ON LINKS THAT PLAY. A student's
 * list is the students' films and no others. Staff see every film, grouped as
 * their own work, what a student sees, and running the institute, so a teacher
 * can walk a student through a student's film. A film opens on a link the
 * server signed for this person, which plays only if the signature is right,
 * against a stand-in film in the local media store.
 */
ensureVideoFixture();
await putLocalObject(helpVideoKey('student-to-do', 'phone', 'video'), readFileSync(VIDEO_FIXTURE), 'video/mp4');
await putLocalObject(
  helpVideoKey('student-to-do', 'phone', 'captions'),
  Buffer.from('WEBVTT\n\n1\n00:00:00.000 --> 00:00:02.000\nA stand-in film.\n'),
  'text/vtt',
);
// The website-only film has a computer cut alone. Only that stand-in is here:
// a phone cut asked for would have nothing to play.
await putLocalObject(helpVideoKey('staff-import-students', 'computer', 'video'), readFileSync(VIDEO_FIXTURE), 'video/mp4');
await putLocalObject(
  helpVideoKey('staff-import-students', 'computer', 'captions'),
  Buffer.from('WEBVTT\n\n1\n00:00:00.000 --> 00:00:02.000\nA stand-in film.\n'),
  'text/vtt',
);
const filmsFor = (...audiences) =>
  audiences.flatMap((a) => HELP_VIDEOS.filter((v) => v.audience === a).map((v) => `help-film-${v.id}`));
/** The film rows a page shows, top to bottom. */
const listedFilms = (page) =>
  page
    .locator('[data-testid^="help-film-"]')
    .evaluateAll((els) => els.filter((e) => e.checkVisibility()).map((e) => e.getAttribute('data-testid')));
/** Whether the open film has loaded from its signed link, captions and all. */
const filmPlays = (page) =>
  page
    .waitForFunction(
      () => {
        const video = document.querySelector('[data-testid="help-video"]');
        const track = video?.textTracks?.[0];
        if (track && track.mode === 'disabled') track.mode = 'hidden';
        return (video?.readyState ?? 0) >= 1 && (track?.cues?.length ?? 0) > 0;
      },
      null,
      { timeout: 20000 },
    )
    .then(() => true, () => false);

await goHome(student, 0);
await more(student, 'more-help');
await student.getByTestId('help-film-student-to-do').waitFor({ timeout: 20000 });
const studentFilms = await listedFilms(student);
check(
  'a student’s Help lists the students’ films, and no teacher’s or administrator’s',
  studentFilms.join() === filmsFor('student').join(),
  studentFilms.join(', '),
);
/*
 * THE STORE BADGES, ABOVE THE FILMS. The web's one way to the phone apps, and
 * the only way to the iPhone app at all: it is unlisted. Each badge is drawn
 * (the image loaded, not the shell in its place) and opens its store's page;
 * the stores themselves are not visited, `window.open` is recorded instead.
 */
await student
  .waitForFunction(
    () => {
      const imgs = [...document.querySelectorAll('[data-testid^="store-"] img')].filter((i) => i.checkVisibility());
      return imgs.length === 2 && imgs.every((i) => i.complete && i.naturalWidth > 0);
    },
    null,
    { timeout: 20000 },
  )
  .catch(() => undefined);
const badges = await student.evaluate(() => {
  const shown = (id) => [...document.querySelectorAll(`[data-testid="${id}"]`)].find((e) => e.checkVisibility());
  const firstFilm = shown('help-film-student-to-do')?.getBoundingClientRect().top ?? 0;
  return ['store-app-store', 'store-google-play'].map((id) => {
    const badge = shown(id);
    const img = badge?.querySelector('img');
    return {
      id,
      label: badge?.getAttribute('aria-label') ?? null,
      drawn: !!img && img.complete && img.naturalWidth > 0,
      above: !!badge && badge.getBoundingClientRect().bottom <= firstFilm,
    };
  });
});
check(
  'Help on the web starts with the App Store and Google Play badges, each drawn, above the films',
  badges.every((b) => b.label && b.drawn && b.above),
  JSON.stringify(badges),
);
await student.evaluate(() => {
  window.__opened = [];
  window.open = (url) => {
    window.__opened.push(String(url));
    return null;
  };
});
await tap(student, 'store-app-store');
await tap(student, 'store-google-play');
const opened = await student.evaluate(() => window.__opened);
check(
  'each badge opens its store’s page for the app',
  opened.join() === [APP_STORE_URL, PLAY_STORE_URL].join(),
  opened.join(', '),
);
await tap(student, 'help-film-student-to-do');
await tap(student, 'help-cut-phone');
// The captions too: a track from another origin loads only under the
// bucket's CORS, which the film's `crossOrigin` asks for.
check('a film opens on a signed link that plays, with its captions', await filmPlays(student));
// WHOLE, controls and all: drawn at the column's width, a standing film ran
// 200px past a phone's bar, its controls and the foot of the app it shows
// below the fold.
const filmFits = await student.evaluate(() => {
  const shown = (id) => [...document.querySelectorAll(`[data-testid="${id}"]`)].find((e) => e.checkVisibility());
  const film = shown('help-film')?.getBoundingClientRect();
  const bar = shown('tab-more')?.getBoundingClientRect();
  return film && bar ? { filmBottom: Math.round(film.bottom), barTop: Math.round(bar.top) } : null;
});
check('a standing film is drawn whole, above the bar', !!filmFits && filmFits.filmBottom <= filmFits.barTop, JSON.stringify(filmFits));
await shot(student, '26b-help-film');

for (const [who, page] of [['a manager', mgr], ['an admin', admin]]) {
  await goHome(page, 0);
  await more(page, 'more-help');
  await page.getByTestId('help-film-student-to-do').waitFor({ timeout: 20000 });
  const films = await listedFilms(page);
  check(
    `${who}’s Help lists every film: the teachers’, the students’, then the administrators’`,
    films.join() === filmsFor('staff', 'student', 'admin').join(),
    films.join(', '),
  );
}
await shot(mgr, '26c-help-staff');
await tap(mgr, 'help-assistant');
check(
  'a teacher finds the address their AI assistant connects to',
  (await mgr.getByTestId('mcp-url').filter({ visible: true }).first().innerText({ timeout: 10000 }).catch(() => '')) === MCP_URL,
);
await shot(mgr, '26d-assistant');
await mgr.goBack();
// Students cannot connect one: their Help has no word of it, and its address opens their own home.
await goHome(student, 0);
await more(student, 'more-help');
await student.getByTestId('help-film-student-to-do').waitFor({ timeout: 20000 });
check('a student’s Help offers no assistant', (await student.getByTestId('help-assistant').count()) === 0);
await student.goto(`${WEB}assistant`, { waitUntil: 'domcontentloaded' });
check(
  'and the page’s own address opens a student’s To do instead',
  (await onToDo(student).then(() => true, () => false)) && (await student.getByTestId('mcp-url').count()) === 0,
);
// The website-only film is listed at this phone width, and opens on its
// computer cut alone: no phone cut is offered or asked for.
await tap(admin, 'help-film-staff-import-students');
check(
  'a website-only film opens on its computer cut at a phone width, with no phone cut to choose',
  (await filmPlays(admin)) && !(await shows(admin, 'help-cut-phone')),
);
// The server half of the promise: a student's film is signed for a teacher.
await tap(mgr, 'help-film-student-to-do');
await tap(mgr, 'help-cut-phone');
check('a student’s film plays for a teacher, on a link signed for them', await filmPlays(mgr));

// ------------------------------------------------------------ the library --
console.log('\nRecording library');
// The cohort and course dropdowns, driven as the real web controls they are:
// `<select>`s, which is what gives them keyboard and type-ahead for free.
await goHome(admin, 0);
await tap(admin, 'tab-library');
await admin.getByTestId('library-play-Session 1').waitFor({ timeout: 20000 });
check('the library lists the recording with nothing chosen', await shows(admin, 'library-play-Session 1'));
check('…and offers no clear control when nothing is narrowing', (await admin.getByTestId('library-clear').count()) === 0);
await admin.getByTestId('library-cohort').selectOption({ label: 'Autumn 2026' });
await admin.getByTestId('library-clear').filter({ visible: true }).first().waitFor({ timeout: 15000 }).catch(() => {});
check(
  'choosing the cohort alone keeps every recording in it',
  (await shows(admin, 'library-play-Session 1')) && (await shows(admin, 'library-clear')),
);
// Inside a chosen cohort the course list carries no cohort suffix.
await admin.getByTestId('library-course').selectOption({ label: 'Arabic I' });
await sawText(admin, 'No recordings match these filters', 15000).catch(() => {});
check(
  'choosing a course narrows to that course — the other course\'s recording is gone',
  (await admin.getByTestId('library-play-Session 1').filter({ visible: true }).count()) === 0 &&
    (await showsText(admin, 'No recordings match these filters')),
);
await admin.getByTestId('library-course').selectOption({ label: 'Hikam Foundations' });
await admin.getByTestId('library-play-Session 1').filter({ visible: true }).first().waitFor({ timeout: 15000 }).catch(() => {});
check('choosing the recording\'s own course shows it', await shows(admin, 'library-play-Session 1'));
await admin.getByTestId('library-course').selectOption({ label: 'Arabic I' });
await sawText(admin, 'No recordings match these filters', 15000).catch(() => {});
await tap(admin, 'library-clear');
await admin.getByTestId('library-clear').first().waitFor({ state: 'detached', timeout: 15000 }).catch(() => {});
check(
  'Clear filters restores the whole library and removes itself',
  (await shows(admin, 'library-play-Session 1')) &&
    (await admin.getByTestId('library-clear').count()) === 0 &&
    (await admin.getByTestId('library-cohort').inputValue()) === '' &&
    (await admin.getByTestId('library-course').inputValue()) === '',
);
await shot(admin, '27-library-filters');

/*
 * A SCREEN THAT CANNOT BE DRAWN SAYS SO, and the app around it still works.
 * One that throws — an emulator-only route, never in a production build —
 * shows "This page could not be shown" inside the app, with the bar, rather
 * than the white page a document the code could not read once made of the
 * live site (SABEEL-RECORDING-WEB-7). The bar is the proof: an app-wide
 * boundary alone would show the message with no way out.
 */
await admin.goto(`${WEB}crash-test`, { waitUntil: 'domcontentloaded' });
await admin.getByTestId('page-failed').filter({ visible: true }).first().waitFor({ timeout: 30000 }).catch(() => {});
const contained = await shows(admin, 'page-failed');
await shot(admin, '27b-page-failed');
await tap(admin, 'tab-library');
const barWorks = await admin
  .getByTestId('library-play-Session 1')
  .filter({ visible: true })
  .first()
  .waitFor({ timeout: 20000 })
  .then(() => true, () => false);
check('a screen that throws says it could not be shown, and the bar still works', contained && barWorks);

// ---------------------------------------------------- a student's history --
console.log('\nStudent history');
// Bilal has been created into a course, disabled, re-enabled and removed from
// the course over the course of this run — every kind of row the page reads,
// in that order. It is read out of the audit log the same run wrote, which is
// the only place it is recorded.
await goHome(admin, 0);
await tap(admin, 'tab-people');
await tap(admin, 'student-open-bilal@example.com');
await admin.getByTestId('student-history').waitFor({ timeout: 20000 });
const historyLines = [
  'Account created',
  'Enrolled in Hikam Foundations · Autumn 2026',
  'Account disabled',
  'Account re-enabled',
  'Removed from Hikam Foundations · Autumn 2026',
];
// The rows arrive from the audit log: read once they are all there, in order.
const history = await until(
  () => bodyText(admin),
  (text) => {
    const at = historyLines.map((line) => text.indexOf(line));
    return at.every((i, n) => i >= 0 && (n === 0 || i > at[n - 1])) && (text.match(/by Faisal Shah/g) ?? []).length >= 5;
  },
);
const order = historyLines.map((line) => history.indexOf(line));
check(
  'the student\'s page tells their story in order: created, enrolled, disabled, re-enabled, removed',
  order.every((i, n) => i >= 0 && (n === 0 || i > order[n - 1])),
  order.join(','),
);
check(
  'each row says who did it, by name',
  (history.match(/by Faisal Shah/g) ?? []).length >= 5,
  `${(history.match(/by Faisal Shah/g) ?? []).length} attributed row(s)`,
);
await shot(admin, '28-student-history');

// From a course's roster to a student's progress, and from the name at the top
// of that page to the same profile People opens.
await openHikam(admin);
await tap(admin, 'student-ledger-fatima@example.com');
await admin.getByTestId('student-ledger-profile').waitFor({ timeout: 20000 });
await tap(admin, 'student-ledger-profile');
await admin.getByTestId('student-history').waitFor({ timeout: 20000 });
const viaLedger = await bodyText(admin);
check(
  "the student's name on their progress page opens their profile",
  /Fatima Ahmed/.test(viaLedger) && /Account created/.test(viaLedger),
);

// A manager reads the same history: what happened to a student's account is
// every colleague's to see, whoever's class it was.
await goHome(mgr, 0);
await tap(mgr, 'tab-people');
await tap(mgr, 'student-open-fatima@example.com');
await mgr.getByTestId('student-history').waitFor({ timeout: 20000 });
await mgr.waitForTimeout(2500);
const mgrHistory = await bodyText(mgr);
check(
  'a manager sees the whole of a student’s account history, as an admin does',
  mgrHistory.includes('Account created') &&
    mgrHistory.includes('Enrolled in Hikam Foundations · Autumn 2026'),
);
check('…without a single refused read', !mgrHistory.includes('Live data error'));

// The manager's student workbook reads what an admin's does but for the audit
// rows, which are pinned to the student's courses. A refusal anywhere means no
// file. The manager also runs Arabic I here, which Fatima is not in.
const arabicDoc = (await readCollection('courses')).find((d) => d.fields.name.stringValue === 'Arabic I');
const arabicId = arabicDoc.name.split('/').pop();
const arabicManagers = arabicDoc.fields.managerUids?.arrayValue?.values ?? [];
const managerUid = (await readCollection('staffUsers'))
  .find((d) => d.fields.email.stringValue === 'manager@oursabeel.com')
  .name.split('/')
  .pop();
await patchField('courses', arabicId, 'managerUids', { values: [...arabicManagers, { stringValue: managerUid }] }, 'arrayValue');
await tap(mgr, 'student-actions');
const mgrBook = await readDownload(mgr, 'student-export-workbook').catch((e) => ({ name: String(e), sheets: [] }));
await patchField('courses', arabicId, 'managerUids', { values: arabicManagers }, 'arrayValue');
const mgrSummary = tabOf(mgrBook, 'Summary');
check(
  'a manager can export the student',
  !!mgrSummary,
  mgrBook.name,
);
check(
  '…with a Courses row for each course the student is in, and no other',
  tabOf(mgrBook, 'Courses')?.rows.slice(2).map((r) => r[0]).join(',') === 'Hikam Foundations',
  tabOf(mgrBook, 'Courses')?.rows.slice(2).map((r) => r[0]).join(','),
);

// A course the manager does not teach: they read all of it, change none of
// it, and may add a student to it while it runs.
await goHome(mgr, 0);
await tap(mgr, 'tab-courses');
await tap(mgr, 'courses-others');
await tap(mgr, 'course-open-Arabic I');
await mgr.getByTestId('course-view-only').waitFor({ timeout: 20000 }).catch(() => {});
check('a course a manager does not teach opens, and says it is view only',
  await shows(mgr, 'course-view-only'));
check('…with a way to add a student and none to rename it or take one off',
  (await shows(mgr, 'roster-add')) &&
    (await mgr.getByTestId('course-rename').count()) === 0 &&
    (await mgr.locator('[data-testid^="roster-remove-"]').count()) === 0);
await mgr.getByText('Checking the roster…').waitFor({ state: 'hidden', timeout: 20000 }).catch(() => {});
await shot(mgr, '40-view-only-course');
await tap(mgr, 'nav-sessions');
await mgr.waitForTimeout(1500);
check('…and its sessions open with no way to add one', (await mgr.getByTestId('sessions-add').count()) === 0 && !(await bodyText(mgr)).includes('Live data error'));

// ----------------------------------------------------------- disabled staff --
console.log('\nDisabled staff');
// The manager's session is finished with; close it BEFORE disabling them, so
// the sign-out their own listeners would otherwise meet cannot count as a
// refused subscription below.
await mgr.close();
await goHome(admin, 0);
await tap(admin, 'tab-people');
await tap(admin, 'segment-staff');
await tap(admin, 'staff-actions-manager@oursabeel.com');
await tap(admin, 'staff-access-manager@oursabeel.com');
// The Disabled section appears only once somebody is in it — that is the
// change landing, not a fixed wait that a slow snapshot outlives.
await admin.getByTestId('staff-disabled').waitFor({ timeout: 10000 });
// THE ROW'S OWN MENU, which is drawn while the row is: the options inside it
// are unmounted with the sheet closed, so counting them proves nothing.
check(
  'a disabled staff member leaves the main list',
  (await admin.getByTestId('staff-actions-manager@oursabeel.com').filter({ visible: true }).count()) === 0,
);
await tap(admin, 'staff-disabled');
await admin.getByTestId('staff-actions-manager@oursabeel.com').waitFor({ timeout: 10000 });
await tap(admin, 'staff-actions-manager@oursabeel.com');
await admin.getByTestId('staff-access-manager@oursabeel.com').waitFor({ timeout: 10000 });
check(
  '…and is found by expanding Disabled, with Re-enable in its menu',
  (await admin.getByTestId('staff-access-manager@oursabeel.com').innerText()).includes('Re-enable'),
);
await shot(admin, '29-staff-disabled');
await tap(admin, 'staff-access-manager@oursabeel.com');
await until(() => admin.getByTestId('staff-disabled').count(), (count) => count === 0);
check(
  're-enabling from inside the section puts them back in the main list',
  (await admin.getByTestId('staff-disabled').count()) === 0 &&
    (await shows(admin, 'staff-actions-manager@oursabeel.com')),
);

// -------------------------------------------------------------------- audit --
// The auditedCall wrapper writes one entry per staff mutation — this whole run
// has performed many, through the real functions emulator. Assert the log is
// populated and correctly attributed (comprehensiveness by construction).
console.log('\nAudit log');
const audit = await readCollection('auditLog');
const actions = new Set(audit.map((e) => e.fields.action?.stringValue));
check(
  'the audit log captured the staff mutations that happened',
  ['createCohort', 'createCourse', 'createStudent', 'createSession', 'submitAttendance', 'setRecordingStatus'].every(
    (a) => actions.has(a),
  ),
  [...actions].sort().join(', '),
);
/*
 * EVERY ENTRY NAMES WHAT IT WAS ABOUT. The names are looked up before the
 * change and again after it, so an id with none was never a thing anybody
 * could have opened, and the history reads "no longer in the app" for good.
 */
const nameless = audit.flatMap((e) => {
  const names = e.fields.names?.mapValue?.fields ?? {};
  const ids = Object.entries(e.fields.targets?.mapValue?.fields ?? {}).map(([key, v]) => [key, v.stringValue]);
  if (e.fields.courseId?.stringValue) ids.push(['courseId', e.fields.courseId.stringValue]);
  return ids.filter(([, id]) => !names[id]).map(([key]) => `${e.fields.action?.stringValue} ${key}`);
});
check('every audit entry names everything it is about', nameless.length === 0, [...new Set(nameless)].join(', '));
const publish = audit.find(
  (e) =>
    e.fields.action?.stringValue === 'setRecordingStatus' &&
    e.fields.detail?.mapValue?.fields?.status?.stringValue === 'published',
);
check(
  'a course-scoped entry (publish) carries its courseId + actor + detail',
  !!publish &&
    !!publish.fields.courseId?.stringValue &&
    !!publish.fields.actorUid?.stringValue &&
    publish.fields.actorRole?.stringValue === 'admin',
);
const cohortEntry = audit.find((e) => e.fields.action?.stringValue === 'createCohort');
check(
  'a cohort-level entry is course-less (null courseId → admin-only)',
  !!cohortEntry && cohortEntry.fields.courseId?.nullValue !== undefined,
);
/*
 * AND IT SAYS WHAT IT CREATED.
 *
 * A create's target does not exist until the call has run, so there is nothing
 * in the request for the wrapper's derivation to pick up — the callable has to
 * set it itself, and until it did, the most privilege-adjacent thing a manager
 * can do audited as "somebody created a student" with no way to tell which. Only
 * a real invocation of the wrapper can prove it, which is why this lives here
 * and not in a unit test.
 */
const targetsOf = (e) => e?.fields?.targets?.mapValue?.fields ?? {};
const studentEntry = audit.find((e) => e.fields.action?.stringValue === 'createStudent');
check(
  'a createStudent entry names the student it created, under the key their history is read by',
  !!targetsOf(studentEntry).studentUid?.stringValue,
  JSON.stringify(Object.keys(targetsOf(studentEntry))),
);
// BOTH renames — there and back — each naming the cohort and the name it was
// given. `find` would return whichever of the two the list happened to put
// first, which is not a property of the log.
const renames = audit.filter((e) => e.fields.action?.stringValue === 'renameCohort');
check(
  'each renameCohort entry names the cohort and the new name',
  renames.length === 2 &&
    renames.every((e) => !!targetsOf(e).cohortId?.stringValue) &&
    renames
      .map((e) => e.fields.detail?.mapValue?.fields?.name?.stringValue)
      .sort()
      .join('|') === ['Autumn 2026', 'Autumn 2026 — Term 1'].sort().join('|'),
  renames.map((e) => e.fields.detail?.mapValue?.fields?.name?.stringValue).join(', '),
);
check(
  'a createCohort entry names the cohort it created',
  !!targetsOf(cohortEntry).cohortId?.stringValue,
  JSON.stringify(Object.keys(targetsOf(cohortEntry))),
);
const sessionEntry = audit.find((e) => e.fields.action?.stringValue === 'createSession');
check(
  'a createSession entry names the session it created',
  !!targetsOf(sessionEntry).sessionId?.stringValue,
  JSON.stringify(Object.keys(targetsOf(sessionEntry))),
);

// ---------------------------------------------------------- password links --
/*
 * PASSWORD LINKS COME FROM THE SERVER, and only to students. The emulator
 * sends no email (`mail.status: 'skipped'`), but the link is still made, and
 * the Auth emulator lists every one it made: that list is what is read here.
 * The sign-in screen answers every address alike; afterwards a link exists for
 * the student's address and for nobody else's.
 */
console.log('\nPassword links');
const linksFor = async (email) =>
  ((await (await fetch(`${AUTH}/emulator/v1/projects/${EMULATOR_PROJECT_ID}/oobCodes`)).json()).oobCodes ?? []).filter(
    (c) => c.email === email,
  ).length;
const asker = await newSession('password-link');
/** The sign-in screen's answer for one address, from a fresh page. */
const askFor = async (email) => {
  await asker.goto(WEB, { waitUntil: 'domcontentloaded' });
  await asker.getByTestId('signin-email').fill(email);
  await tap(asker, 'signin-reset');
  await sawText(asker, PASSWORD_LINK_ANSWER).catch(() => {});
  return (await bodyText(asker)).includes(PASSWORD_LINK_ANSWER);
};
const NOBODY = 'nobody-at-all@example.com';
const before = { fatima: await linksFor('fatima@example.com'), staff: await linksFor(FIRST_ADMIN_EMAIL), nobody: await linksFor(NOBODY) };
const answered = [await askFor(NOBODY), await askFor(FIRST_ADMIN_EMAIL), await askFor('fatima@example.com')];
await shot(asker, '58-password-link');
check('the sign-in screen gives every address the same answer: unknown, staff, student', answered.every(Boolean), JSON.stringify(answered));
// Asked last, so once the student's link exists the two before it are settled.
const fatimaLinks = await until(() => linksFor('fatima@example.com'), (count) => count !== before.fatima, 30000, 500);
check(
  'afterwards a link is made for the student, and none for staff or an unknown address',
  fatimaLinks === before.fatima + 1 && (await linksFor(FIRST_ADMIN_EMAIL)) === before.staff && (await linksFor(NOBODY)) === before.nobody,
  JSON.stringify({ before, fatima: fatimaLinks, staff: await linksFor(FIRST_ADMIN_EMAIL), nobody: await linksFor(NOBODY) }),
);
await asker.context().close();

// More → Change password: the student's own account.
const selfLink = await newSession('password-self');
await selfLink.getByTestId('signin-email').fill('fatima@example.com');
await selfLink.getByTestId('signin-password').fill('StudentPass123!');
await tap(selfLink, 'signin-student');
await onToDo(selfLink);
const beforeSelf = await linksFor('fatima@example.com');
// A double tap, as a hurried hand makes it: one link, not two (each spends
// one of the address's three an hour).
await tap(selfLink, 'tab-more');
await selfLink.getByTestId('more-password').filter({ visible: true }).first().dblclick();
const selfSaid = await selfLink.getByText('Reset link sent', { exact: true }).filter({ visible: true }).first().waitFor({ timeout: 20000 }).then(() => true, () => false);
await selfLink.waitForTimeout(3000);
check('More → Change password sends the student one link for their own account, however hurried the tap', selfSaid && (await linksFor('fatima@example.com')) === beforeSelf + 1);
await selfLink.context().close();

// Staff resend from the student's page, and the student's history says so.
await goHome(admin, 0);
await tap(admin, 'tab-people');
await tap(admin, 'student-open-fatima@example.com');
const beforeResend = await linksFor('fatima@example.com');
await tap(admin, 'student-actions');
await tap(admin, 'student-resend');
const resent = await sawText(admin, 'Password link sent to fatima@example.com.').then(() => true, () => false);
const historyLine = await sawText(admin, 'Password reset link sent').then(() => true, () => false);
check(
  'staff resend a password link, for the student’s account, and their history says which link was sent',
  resent && historyLine && (await linksFor('fatima@example.com')) === beforeResend + 1,
);

// -------------------------------------------------------- report a problem --
/*
 * REPORT A PROBLEM, from More, for a student and for staff. The promise: what
 * the person writes reaches the administrators, once, in their name; nothing
 * they typed is lost to a stray Back. "Reaches" ends at the server here: the
 * Functions emulator sends no email (`mail.status: 'skipped'`), and what the
 * email says is held by conduct.integration.test.ts and gmail.test.ts.
 */
console.log('\nReport a problem');
const reportsOf = async (role) =>
  (await readCollection('reports')).filter((d) => d.fields.role?.stringValue === role).map((d) => d.fields);
const reporter = await newSession('reporter');
await reporter.getByTestId('signin-email').fill('fatima@example.com');
await reporter.getByTestId('signin-password').fill('StudentPass123!');
await tap(reporter, 'signin-student');
await onToDo(reporter);
await more(reporter, 'more-report');
await reporter.getByTestId('report-text').filter({ visible: true }).first().waitFor({ timeout: 20000 });
check('More → Report a problem opens one field and Send', (await screenTitle(reporter)) === 'Report a problem' && (await shows(reporter, 'report-send')));
const REPORT_TEXT = 'A comment on Session 1 called another student names. It was posted by Bilal Khan.';
await reporter.getByTestId('report-text').fill(REPORT_TEXT);
await shot(reporter, '60-report');
// Back with words in the field asks first; Stay keeps every one of them.
await reporter.goBack();
const askedFirst = await reporter
  .getByTestId('leave-stay')
  .filter({ visible: true })
  .first()
  .waitFor({ timeout: 10000 })
  .then(() => true, () => false);
if (askedFirst) await tap(reporter, 'leave-stay');
await reporter.waitForTimeout(800);
check(
  'Back with an unsent report asks first, and Stay keeps what was written',
  askedFirst && (await screenTitle(reporter)) === 'Report a problem' && (await reporter.getByTestId('report-text').inputValue()) === REPORT_TEXT,
);
const studentReportsBefore = (await reportsOf('student')).length;
await tap(reporter, 'report-send');
const sentSaid = await sawText(reporter, 'Sent. An administrator will reply by email within a day.').then(() => true, () => false);
check('Send says it went, and empties the field', sentSaid && (await reporter.getByTestId('report-text').inputValue()) === '');
await shot(reporter, '61-report-sent');
const studentReports = await reportsOf('student');
const kept = studentReports.find((f) => f.text?.stringValue === REPORT_TEXT);
check(
  'exactly one report is kept, in the student’s own name, address and words, and the emulator emailed nothing',
  studentReports.length === studentReportsBefore + 1 &&
    kept?.displayName?.stringValue === 'Fatima Ahmed' &&
    kept?.email?.stringValue === 'fatima@example.com' &&
    kept?.platform?.stringValue === 'web' &&
    /^v\d/.test(kept?.appVersion?.stringValue ?? '') &&
    kept?.mail?.mapValue?.fields?.status?.stringValue === 'skipped',
  JSON.stringify(kept ?? null).slice(0, 300),
);
// With nothing in the field, Back simply leaves.
await reporter.goBack();
const leftFreely = await onToDo(reporter, 10000).then(() => true, () => false);
check('with nothing unsent, Back leaves without asking', leftFreely && !(await shows(reporter, 'leave-stay')));
await reporter.context().close();

await goHome(admin, 0);
await more(admin, 'more-report');
await admin.getByTestId('report-text').filter({ visible: true }).first().waitFor({ timeout: 20000 });
await admin.getByTestId('report-text').fill('The recording for Session 1 has someone else’s meeting in it.');
await tap(admin, 'report-send');
const staffSent = await sawText(admin, 'Sent. An administrator will reply by email within a day.').then(() => true, () => false);
check(
  'staff report a problem from the same place, kept in their name',
  staffSent && (await reportsOf('admin')).some((f) => f.email?.stringValue === FIRST_ADMIN_EMAIL),
);

// ---------------------------------------------------------------- two tabs --
/*
 * TWO TABS, ONE CACHE. Signing out in one tab cleared the cache the other was
 * reading: every listener there ended "aborted" on screen, and a sign-in in
 * that tab never arrived. The other tab now lets go first and starts again at
 * sign-in, where the next person signs in.
 */
console.log('\nTwo tabs');
const twoTabs = await browser.newContext({ viewport: { width: 390, height: 844 } });
const tabA = await twoTabs.newPage();
watchPage(tabA, 'tab-a');
await tabA.goto(WEB, { waitUntil: 'domcontentloaded' });
await tabA.getByTestId('signin-email').fill('fatima@example.com');
await tabA.getByTestId('signin-password').fill('StudentPass123!');
await tap(tabA, 'signin-student');
await tabA.getByTestId('tab-classes').waitFor({ timeout: 30000 });
const tabB = await twoTabs.newPage();
watchPage(tabB, 'tab-b');
await tabB.goto(WEB, { waitUntil: 'domcontentloaded' });
await tabB.getByTestId('tab-classes').waitFor({ timeout: 30000 });
await more(tabA, 'more-sign-out');
await tabB.getByTestId('signin-email').waitFor({ timeout: 30000 }).catch(() => {});
await tabB.waitForTimeout(1500);
const tabBShows = await bodyText(tabB);
await tabB.getByTestId('signin-email').fill('bilal@example.com');
await tabB.getByTestId('signin-password').fill('BilalPass123!');
await tap(tabB, 'signin-student');
const tabBSignedIn = await tabB.getByTestId('tab-classes').waitFor({ timeout: 30000 }).then(() => true, () => false);
check(
  'signing out in one tab leaves the other at a sign-in that works, with no fault shown',
  !/Live data error|aborted/.test(tabBShows) && tabBSignedIn,
  tabBShows.replace(/\s+/g, ' ').slice(0, 160),
);
await twoTabs.close();

console.log('\nLive data');
check(
  'not one live subscription was refused in the entire walkthrough',
  listenerDenials.length === 0,
  [...new Set(listenerDenials)].join(' | '),
);
// An exception or rejection that reached the top of ANY page is a defect,
// whatever else passed — it was collected and printed for months without
// failing anything. The outsider's page included: its account is deleted as
// it signs in, and the sign-in that fails for it is caught and answered on the
// sign-in screen like any other.
const unhandled = consoleErrors.filter((e) => /UNHANDLED/.test(e));
check(
  'nothing reached the top of any page unhandled',
  unhandled.length === 0,
  unhandled.slice(0, 3).join(' | '),
);

check('React reports no fault in any screen', reactFaults.length === 0, reactFaults.join(' | '));

console.log('\nThe export');
/*
 * Everything above runs on the dev server, which does not tree-shake. The site
 * is the export `sabeel-ci build-web` makes, which does, so a module wrongly
 * shaken out would first fail on the live site. e2e-stack.sh builds it with
 * --emulators into app/dist-web; a student signs in on it here.
 */
const EXPORT_DIR = 'app/dist-web';
const exportTypes = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.ttf': 'font/ttf', '.png': 'image/png', '.json': 'application/json' };
const exportServer = createServer((req, res) => {
  const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  let file = `${EXPORT_DIR}${path}`;
  if (path === '/' || !existsSync(file) || statSync(file).isDirectory()) {
    // A missing script or asset is a 404, as on Hosting; only routes fall back.
    if (path.startsWith('/_expo/') || path.startsWith('/assets/')) {
      res.writeHead(404).end();
      return;
    }
    file = `${EXPORT_DIR}/index.html`;
  }
  res.setHeader('content-type', exportTypes[extname(file)] ?? 'application/octet-stream');
  createReadStream(file).pipe(res);
});
await new Promise((r) => exportServer.listen(0, '127.0.0.1', r));
const shipped = await browser.newContext({ viewport: { width: 390, height: 844 } });
const shippedPage = await shipped.newPage();
watchPage(shippedPage, 'export');
const shippedErrors = [];
shippedPage.on('pageerror', (e) => shippedErrors.push(String(e)));
await shippedPage.goto(`http://127.0.0.1:${exportServer.address().port}/`, { waitUntil: 'domcontentloaded' });
await shippedPage.getByTestId('signin-email').waitFor({ timeout: 40000 });
check('the export shows no dev sign-in, though built for the emulators', !(await shows(shippedPage, 'dev-sign-in')));
await shippedPage.getByTestId('signin-email').fill('fatima@example.com');
await shippedPage.getByTestId('signin-password').fill('StudentPass123!');
await tap(shippedPage, 'signin-student');
await onToDo(shippedPage);
await tap(shippedPage, 'tab-classes');
await shippedPage
  .waitForFunction(
    () => [...document.fonts].some((f) => f.family.replace(/"/g, '') === 'sabeel-icons' && f.status === 'loaded'),
    null,
    { timeout: 15000 },
  )
  .catch(() => {});
const shippedIcons = await shippedPage.evaluate(async () => {
  await document.fonts.ready;
  return [...document.fonts].filter((f) => f.family.replace(/"/g, '') === 'sabeel-icons').map((f) => f.status);
});
check('a student signs in on the export, and its icons draw', shippedIcons.includes('loaded'), shippedIcons.join(', '));
/*
 * THE SHIPPED BUNDLE CARRIES A GIVEN RECORDING. Written out of band, as the
 * callable writes one, on a published recording in a class she is in and
 * not required of her: it is on her To do under Optional, and its player
 * says there is nothing to mark.
 */
const shippedUid = (await readCollection('students')).find((d) => d.fields.email?.stringValue === 'fatima@example.com')?.name.split('/').pop();
const myClasses = new Set(
  (await readCollection('enrollments'))
    .filter((e) => e.fields.studentUid?.stringValue === shippedUid && e.fields.active?.booleanValue === true)
    .map((e) => e.fields.courseId?.stringValue),
);
// Classes whose recordings still play: open, or archived with listening on.
const allCourses = await readCollection('courses');
const playableClasses = new Set(
  allCourses
    .filter((c) => c.fields.effectiveActive?.booleanValue === true || c.fields.archivedAccess?.booleanValue === true)
    .map((c) => c.name.split('/').pop()),
);
const shippedToday = todayInZone(INSTITUTE_TIMEZONE);
const sessionsById = new Map((await readCollection('sessions')).map((d) => [d.name.split('/').pop(), d.fields]));
const allRecordings = await readCollection('recordings');
const shippedGiven = allRecordings.find((d) => {
  const f = d.fields;
  const sess = sessionsById.get(f.sessionId?.stringValue);
  // Not required of her now: not excused, or excused with the date gone.
  const requiredNow =
    sess?.attendance?.mapValue?.fields?.[shippedUid]?.stringValue === 'excused' && (sess?.dueDate?.stringValue ?? '') >= shippedToday;
  return myClasses.has(f.courseId?.stringValue) && sess?.attendanceSubmittedAt?.integerValue !== undefined && !requiredNow;
});
// The run ends with its term archived, its last recording archived after its
// date. Out of band, the state that recording would be in had it never been
// archived: published, its date gone (Publish refuses a date that has gone,
// which is why it is not pressed), and its class's recordings open.
const shippedClass = shippedGiven?.fields.courseId?.stringValue;
if (shippedClass && !playableClasses.has(shippedClass)) await patchField('courses', shippedClass, 'archivedAccess', true, 'booleanValue');
if (shippedGiven && shippedGiven.fields.status?.stringValue !== 'published') {
  await patchField('recordings', shippedGiven.name.split('/').pop(), 'status', 'published');
}
check(
  'control: there is a recording to give her for the export',
  !!shippedGiven,
  shippedGiven
    ? String(shippedGiven.name)
    : JSON.stringify({
        classes: [...myClasses],
        playable: [...playableClasses],
        recordings: allRecordings.map((r) => [r.fields.title?.stringValue, r.fields.status?.stringValue, r.fields.courseId?.stringValue]),
      }).slice(0, 600),
);
if (shippedGiven) {
  const rid = shippedGiven.name.split('/').pop();
  const title = shippedGiven.fields.title?.stringValue;
  await writeDoc('givenRecordings', `${shippedUid}_${rid}`, {
    studentUid: { stringValue: shippedUid },
    recordingId: { stringValue: rid },
    courseId: { stringValue: shippedGiven.fields.courseId?.stringValue },
    openUntil: { stringValue: addDays(todayInZone(INSTITUTE_TIMEZONE), 7) },
    givenAt: { integerValue: String(Date.now()) },
    givenBy: { stringValue: 'e2e' },
  });
  await tap(shippedPage, 'tab-todo');
  const onExport = await shippedPage
    .getByTestId(`optional-${title}`)
    .filter({ visible: true })
    .first()
    .waitFor({ timeout: 20000 })
    .then(() => true, () => false);
  if (onExport) await tap(shippedPage, `optional-${title}`);
  const nothingToMark = onExport
    ? await shippedPage.getByTestId('optional-completion').filter({ visible: true }).first().waitFor({ timeout: 20000 }).then(() => true, () => false)
    : false;
  check('on the export, a given recording is under Optional, with nothing to mark', onExport && nothingToMark, title);
}
check('with no uncaught error on the page', shippedErrors.length === 0, shippedErrors.slice(0, 3).join(' | '));
await shipped.close();
exportServer.close();

// ------------------------------------------------------------------ result --
await browser.close();
console.log(`\nconsole errors: ${consoleErrors.length ? consoleErrors.slice(0, 5).join(' | ') : 'none'}`);
console.log(`screenshots in ${SHOTS}/ — look at them`);
if (failures.length) {
  console.error(`\n${failures.length} FAILED:\n  ${failures.join('\n  ')}`);
  process.exit(1);
}
console.log('\nall checks passed');
