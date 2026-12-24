# Sabeel Institute LMS — Working Rules for Claude

## What this project is

The learning management system for Sabeel Institute's adult classes:
attendance, class recordings, assignments and grades. Built today: attendance
registers, class recordings — audio and video, in parts and versions — that
students who missed a class play in the app, and an accountability ledger for
staff. Faisal is the
developer; the institute's staff are the admins/managers.

**This repo is the permanent home, and its project holds the institute's real
records** (since 2026-11-26). `Sabeel-Institute/lms` on GitHub, Firebase
project `oursabeel-lms` under the oursabeel.com account. It carries the full
history of `faisal-shah/sabeel-recording-app`, whose Firebase project
`sabeel-class-recordings` (gmail account) is retired and kept read-only, its
reminders paused. Never point a command from this checkout at
`sabeel-class-recordings`, but for reading it with `seed-from-legacy`.

- **The project's identity has one source:** `FIREBASE_PROJECT_ID`, `APP_NAME`
  and `APP_SHORT_NAME` in `packages/shared/src/constants.ts`. Files that cannot
  import it restate it, and `functions/test/unit/projectIdentity.test.ts` holds
  them to it and fails if the legacy project id, its project number or the old
  Android package appears in any code or config.
- **Phase 0 of `docs/plans/SWITCHOVER.md` is done** (2026-10-12):
  `oursabeel-lms` is deployed and every release ships from this repo. Media
  is on R2 and Zoom imports go through the copier Worker
  (`cloudflare/media-copier`, its own workspace with tests that run in workerd);
  what remains is listed in `docs/plans/MEDIA-ON-CLOUDFLARE.md`. The Worker
  deploys before the Functions that call it.
- **Real students and staff are here, and nothing may invent or wipe data.**
  `config/app.realDataSince` records the day the switchover seed copied the
  institute's cohorts in; the seed and the demo seeds refuse from then on
  (`scripts/lib/before-switchover.mjs`). Test on the emulators, or with the
  test-alpha accounts and the App Review class, which belong to no real class.
- **Push notifications reach nobody** (`NOTIFY_AUDIENCE=` empty in
  `functions/.env.oursabeel-lms`) until Faisal says to send them to
  `everyone`. Notification work is tested on the emulators, or on the live
  site with Faisal's own account, asking him what arrived.

The plans:

- `docs/plans/SWITCHOVER.md` — accounts, Phase 0, seeding, the switchover.
- `docs/plans/MEDIA-ON-CLOUDFLARE.md` — all media on R2, Zoom copied by a
  Cloudflare Worker.
- `docs/plans/VIDEO-AND-MULTIPLE-MEDIA.md` — video, parts and versions per
  session, the new Zoom picker and player.
- `docs/proposals/lms-assignments-proposal.html` — assignments and grades.

The rules below describe the app as it is today. Each plan lists the rules it
changes; change them in the same batch as the code.
Source of truth: `docs/PRODUCT_BRIEF.md` (product decisions & data model),
`PLAN.md` (the build order and locked architecture decisions),
`docs/PHASE_STATUS.md` (live status), `docs/DEV-TOOLING.md` (what each script
guards against, and which failures are environmental rather than yours).

## Stack knowledge lives in a shared skill, not here

Recurring traps of this stack (Expo, Metro, react-native-web, Firebase JS SDK,
Cloud Functions, FCM, emulator behaviour, build/export mechanics) live in the
**`expo-firebase-stack` skill** — source `faisal-shah/agent-skills`, installed at
`~/.claude/skills/expo-firebase-stack/`. Read its closing section, **"How this
stack fools you"**, *before* a debugging session, not during one.

**The boundary is one question: would this be true for a different company
building on the same stack?** Yes → the skill. No → this file (product
invariants, brand, ports/AVD conventions, phase process, division of labour,
anything naming this project).

**The skill repo is PUBLIC.** Nothing naming this project goes into it — no
project ids, internal domains, email addresses, AVD names, secrets or product
decisions. Generalise first, then grep for identifiers before pushing.

**Installation is a COPY, not a symlink.** Editing a skill changes nothing an
agent reads until `skills/<name>/install.sh --claude` runs again, and a stale
installed copy looks identical to a current one. Re-run after every pull.

**Never copy the skill's content into this repo.** `docs/STACK-GOTCHAS.md` is a
stub for that reason. A stub cannot drift.

**Contribute back in the same batch as the fix.** This app is the first Sabeel
project to use Cloud Storage, long-media playback, background audio and offline
media, so it is the one most likely to find something new. The skill has
**"Cloud Storage and long media"** (including background-audio setup and how to
verify it on an AVD with `dumpsys`) and, under **"Offline persistence"**, the
outbox pattern and why a write made with the screen locked does not leave the
device until the app comes back.

The skill also carries `tools/bootstrap-linux.sh`, which installs this whole
toolchain on a fresh machine under `$HOME` with no root. See
`docs/DEV-TOOLING.md`.

## Product invariants

Do not silently change any of these.

- **Audio and video, as the class made them, and nothing transcoded.** A
  recording holds media items: parts (stretches of class, played in order) and
  versions (formats of a part — slides and speaker, slides only, audio only),
  `packages/shared/src/media.ts`. Video is MP4 (H.264 + AAC). Video is where the
  storage goes (about 5x the audio for Zoom's slides and speaker), so the Zoom
  picker shows what a choice costs to keep before anything is copied, and
  "Audio only" is always one tap away in the player. Plan:
  `docs/plans/VIDEO-AND-MULTIPLE-MEDIA.md`.
- **Being marked EXCUSED is the whole of what makes listening required.** One
  `assignments` document both grants access to a recording and requires listening
  to it, and it lapses when the session's due date passes. Enrolment opens no
  recording (it does give a student the class's assignments, which have nothing
  to do with the register); `present` and `absent` open nothing. "Everyone must
  listen" is said by excusing everyone. Access and accountability for the excused
  are deliberately one fact — see the decision log; do not re-split them.
- **A recording given to one student is optional and counted nowhere.** Staff of
  the class open one recording to one enrolled student until a date, once the
  session's attendance is submitted (`givenRecordings`, `functions/src/given.ts`,
  `docs/plans/GIVE-A-RECORDING.md`). It sits on To do under Optional, never Next
  up; it has no Mark complete, no Missed, no reminder, and it counts in nothing:
  the ledger's counts, the workbooks and the stats ignore it (Progress lists it
  under Given to, apart). It has no `active` flag: whether it plays
  is worked out from its date, the student's enrolment, the recording's status
  and the class's setting (`listenWindow` in `@sabeel/shared`, the one answer
  the player, the docked bar, To do and `getPlaybackUrl` read). A student
  required to listen right now cannot be given it. Any admin or manager of the
  class may move its date or take it back, whoever gave it; each call names
  what its sheet saw (`expect`), so a colleague's change is refused, never
  overwritten.
- **A session's due date is required, and is never written in the past.** It is
  the day access closes, so a blank one would mean permanent access. It may
  BECOME past by the passage of time — that is how a recording closes — but no
  callable will write one that has already gone, and none will excuse a student
  for a session whose deadline has passed. Nothing is ever born expired.
- **The deadline is enforced at the AUDIO, not in the rules.** `firestore.rules`
  gates a recording's metadata on an active assignment or a given recording;
  `getPlaybackUrl` gates the audio on the date (the grant's, or the given
  recording's `openUntil`, which is never written in the past either). Comparing `request.time` to a `YYYY-MM-DD` string in the
  institute timezone would be a second copy of the maths in `@sabeel/shared`, free
  to drift. Enforced **at minting**, precisely: a URL issued late on the last day
  works for its full twelve hours and nothing revokes it — inside the threat
  model, and written down at `SIGNED_URL_TTL_MS`.
- **Every staff member reads every course, and everything in it**
  (Faisal, 2026-12-15): sessions, attendance, recordings, listening, work,
  grades, handouts, every student's progress. Changing a course is for its
  own teachers (`managerUids`) and admins (`requireCourseScope`), with one
  exception: any teacher may ADD a student to any running course
  (`requireCourseAdd`), never remove one. A screen hides what the reader may
  not change (`useMayEdit`); Today, reminders and notifications stay about a
  teacher's own courses. A student's name, address, classes now and first
  sign-in are on `students/{uid}`:
  `classes` is kept in the same transaction as each enrolment
  (`functions/src/currentClasses.ts`) and by a class's rename, so anything that
  writes an enrolment or a class's name goes through them. The history is
  `ACCOUNT_ACTIONS` in `@sabeel/shared`, the list the audit rule restates.
- **An AI assistant reads as the staff member who connected it, and changes
  nothing.** The MCP server (`functions/src/mcp*.ts`, `docs/MCP.md`) is for
  managers and admins, checked against the live records on every call. It reads
  only what `firestore.rules` lets a teacher list (`MCP_READS`, held by
  `rules.mcp.test.ts`), never a student's draft; it answers with the shared
  functions the screens use; and any assistant may connect, the sign-in page
  naming it by its web address and never by the name it gave. A field reaches
  assistants when it is added to `mcpAnswers.ts`, not before. Help tells staff
  how to connect one, on the website and in the phone apps (Faisal,
  2026-12-24); students are never shown it and cannot connect.
- **A handout is open while the student is enrolled and the class runs**, text
  and files alike, and a class's join link is written to no history: it can hold
  a passcode.
- **Students never read a session.** The attendance map holds the whole roster and
  Firestore has no field-level security, so each student's own mark is projected
  server-side onto `attendanceRecords/{uid}_{sessionId}`. The session stays
  canonical; the projection is derived from it, never the reverse.
- **Completion is student-attested.** Playback progress is audit evidence, not the
  gate. There is no listened-percentage threshold; the app only blocks completion
  if the student has never played the recording.
- **Playback URLs expire.** Media lives in a private Cloudflare R2 bucket; a
  student plays it through a 12-hour pre-signed URL minted by a callable that has
  already checked their grant (`functions/src/mediaStore.ts`). Never a public
  bucket, an `r2.dev` URL or any link that does not expire, which is the one
  thing the threat model rules out. Never proxy audio through a Function: the
  60-minute timeout kills a 2-hour session. Uploads are multipart: the client
  gets pre-signed URLs for the PARTS of one upload, the server joins them, and a
  finished upload takes no more parts, so no URL a client holds can replace a
  file (`functions/src/uploads.ts`). The help films (More → Help) live in
  the same bucket under `help/` and play on the same kind of link
  (`getHelpVideoUrl`): a student the students' films only, staff every film,
  the students' included; they are recorded by `scripts/tutorials`, and a
  change to what a film teaches means it is recorded again
  (`docs/DEV-TOOLING.md`, "The help films"); a bug fix never does, unless the
  film showed the bug, and the same holds for the manual's pictures (Faisal,
  2026-12-03). The manual ends with **What's new**, the user-facing changes
  of each release in plain words, newest first: every release adds its entry
  with its deploy-log entry.
- **Adult learner tone.** Required, listen by / watch by, missed, completed, pending
  sync. "Missed" rather than "overdue" once access has closed: overdue implies
  still doable. Never childish, punitive, or shaming language.
- **Two auth populations.** Staff sign in with Google and must be on
  `oursabeel.com` *and* approved by an admin — the domain check is server-side, the
  client `hd` hint is UX only. Students use email/password accounts created by
  staff, and **only a student signs in with a password**: the blocking
  `beforeSignIn` (`functions/src/signUpGate.ts`) refuses a password sign-in
  to staff, admins and accounts with no role, and the screen reads it as a
  wrong password. Password links go only to students. Which courses a
  manager changes is decided **class by class**; cohort assignment grants
  nothing.
- **The phone apps never create an account, and must not learn how** (Android
  and iOS alike). Both
  stores require in-app account DELETION only if an app supports account
  CREATION — and Play also triggers if the app merely *points* at a sign-up flow
  elsewhere. Satisfying neither trigger is what lets this app ship without a
  deletion flow that would have to decide what happens to a student's academic
  record. So: `CAN_CREATE_ACCOUNTS` keeps creation on web, `accountExists` gates
  `signInWithCredential`, and **no screen names the website as somewhere to get
  an account** — no link, no sentence, however helpful it would be. The refusal
  says "Contact your administrator." Decision record:
  `docs/STORE-RELEASE.md`.
- **Disable, archive, unpublish — don't delete.** Permanent deletion of anything
  carrying **listening history** is admin-only, needs strong confirmation, and is
  audited. **A class or a session is deleted only while it is empty**,
  whoever asks: a class (no attendance, recording, assignment,
  handout or given recording) by an admin, a session (no attendance, no
  recording) by its teacher. `clearAttendance` takes back a register submitted
  by mistake while the session has no recording. Five more deletions are
  deliberately a manager's: removing a completion override they set; removing a
  file from an unpublished draft so a bad one can be replaced; deleting an
  assignment no student has started (once any student has a draft, a hand-in, a
  grade or a teacher's mark on it, only an admin may); taking back a recording
  given to one student, which is a permission, not history (the listening
  stays); and deleting a handout. A published recording's playable files are
  hidden, never removed; a file no student ever saw (still arriving, or failed)
  can be removed from any recording. None destroys history, all are audited, and
  all are ordinary corrections to their own class — see `docs/PRODUCT_BRIEF.md`.
- **The institute's rules come before the app, and reports go by email.**
  An account that has not accepted the current `RULES_VERSION` sees
  `RulesScreen` in place of the whole navigator, after the pending and
  disabled gates; only `acceptRules` records the agreement, on the account's
  own record. Report a problem keeps `reports/{id}` and emails the
  administrators from `apps-noreply@` (`functions/src/mail.ts`); no client
  reads or writes `reports`, and no screen lists them. Store decision record:
  `docs/STORE-RELEASE.md`, decision 4.
- **BRAND COLORS ARE FIXED.** `docs/BRAND.md` and the shared `sabeel-brand`
  skill are the authority. Single light theme, **no dark mode**. Never hardcode a
  colour; the ESLint rule will reject it. `app/src/theme/palette.ts` is the only
  exception.

## Stack (locked)

- One Expo codebase (`app/`): Android (local Gradle builds, committed `android/`),
  iOS (release builds with Xcode on GitHub's macOS runners, `ios.yml`; local
  debug builds and the iPhone simulator run on Linux through x86Sim — see
  `ci-tools` README, "An iPhone on Linux"; `ios/` is generated by
  `expo prebuild --platform ios`, gitignored, and everything it needs lives in
  `app.json` — `docs/IOS-BUILD.md`), **NO EAS**, + web via react-native-web
  (`expo export --platform web` → Firebase Hosting). Platform seams as
  `.web.ts(x)` siblings.
- Firebase **JS SDK on all surfaces** (not react-native-firebase — no web support).
- Backend: Cloud Functions (TS, nodejs22, us-central1) + Firestore. Media in
  **Cloudflare R2** (bucket `oursabeel-lms-media`), reached through the S3 API
  with two bucket-scoped keys: read signs playback, write uploads and deletes.
  No Firebase Storage bucket exists. Per-project settings (endpoint, bucket,
  who gets notifications) are in `functions/.env.<projectId>`.
- Monorepo (npm workspaces): `app`, `functions`, `packages/shared`. Shared types
  and constants live in `@sabeel/shared`.
- **How an AI assistant signs in is app-kit's** (`src/assistant-sign-in`, its
  `docs/DESIGN-ASSISTANT-SIGN-IN.md`), one for the LMS and Kanban:
  registration, the page, codes, tokens. `functions/src/mcpSignIn.ts` gives it
  the LMS's words and who may connect. Assistants hold its client ids and
  tokens for months, so a change must read what earlier versions wrote.
- **Rich text is `Sabeel-Institute/app-kit`'s**, shared with the Kanban app:
  the stored five-element markdown and its converters (re-exported by
  `@sabeel/shared`; the functions bundle inlines them from app-kit's source,
  resolved from the root install, so `functions/package.json` never names it
  and Cloud Build never fetches it), both editors, the display and the link
  panel. Pinned by commit in `app` and `packages/shared`; move both together. The app hands
  it its theme, `Sheet` and `Icon` through `RichTextProvider`
  (`app/src/richTextKit.tsx`); the web loads the editor on demand
  (`LazyRichEditor.web.tsx`, from `rich-text/ui/editor`).
  `react-native-enriched-html` is at the exact version app-kit pins, and
  runs unpatched. A change lands in app-kit by pull request; its `docs/DESIGN-RICH-TEXT.md`
  is the full statement, link rules included.
- Config-as-code: `firestore.rules`, `firestore.indexes.json` and the R2 bucket's
  settings deploy from the repo, never console-edited.

## Dev & test loops

- Unit: `npm test` (Vitest: shared, functions **and app** — the app's node-only
  suite covers its pure logic, the playback session and the work queue).
- **This checkout owns emulator ports 61300-61399**, ci-tools' block for this
  app (`emulators.base` in `ci-tools.json`): the emulators on 61300-61309, the
  walkthrough's web dev server on 61310 (`web`) and the sweep's on 61311
  (`sweep`), the device pass's throttling proxy on 61312, and the local media
  store on 61320-61327, its S3 API on 61327. The legacy `sabeel-recording-app`
  checkout owns 61100+, and the sibling repos own 61000+ and 61200+. Firebase's
  default ports are the same for every checkout, so two suites on them kill
  each other's Firestore. Scripts read every port from ci-tools (`npx
  sabeel-ci ports <name>`, `ports(config(root))` in Node) and state none;
  `npx sabeel-ci check-app` holds `firebase.json` and `app/src/env.ts` to the
  block, and `npm run emulators:free` stops only this checkout's leftovers
  inside it. Details in `docs/DEV-TOOLING.md`.
- Rules/integration: `npm run test:emulator` — two passes: the rules tests
  against Firestore and Auth alone, where a write fires no trigger, then the
  integration tests with the Functions emulator and the local media store
  (SeaweedFS standing in for R2, started by `scripts/with-media-store.mjs`).
  Needs JDK 21 and SeaweedFS (`docs/DEV-TOOLING.md`). The functions sign real URLs against SeaweedFS, which
  checks signatures and expiry like R2, so the production signing path runs
  locally.
- Browser e2e: `npm run test:e2e`. The flow walkthrough; it resets Firestore and
  Auth as it goes. It ends on the web export `sabeel-ci build-web --emulators`
  makes, tree-shaken as the site is, which the dev server is not: a student
  signs in there, so a module wrongly shaken out fails here and not on the
  live site. `scripts/e2e-stack.sh` starts the emulators and a dev server
  for the run and stops them after, so it needs nothing running, and CI runs the
  same command. Against a stack you started yourself: `node scripts/web-e2e.mjs`.
- Layout sweep: `npm run test:screens`. Every screen of both populations at five
  widths straddling the content-column cap, **asserted**, not just photographed.
  Same runner, same CI job (the browser matrix). `SWEEP_WIDTHS=320` for a tight
  loop.
- Web push taps: `npm run test:e2e:push`. Every kind of notification delivered
  to the real service worker in full Chromium and tapped, with a tab open and
  with none; each must land on its subject. Same runner, same CI job.
- Web: `npx expo start --web` in `app/`, or `npm run web:export -w @sabeel/app`
  for the bundle that actually ships.
- Android: `npx sabeel-ci emulator headless` (AVD `tb_emu`), then `npx expo
  run:android` in `app/`. Firebase emulators from the AVD = `10.0.2.2`; from web =
  the literal `127.0.0.1`, never `localhost` (the emulators bind IPv4-only and
  `localhost` can resolve to `::1` first). Media is the exception on the AVD:
  signed URLs name `127.0.0.1:61327` and the host is part of the signature, so
  run `adb reverse tcp:61327 tcp:61327` rather than rewriting the URL.
- iOS: release builds run on GitHub's macOS runners (`ios.yml`), and the Native
  workflow runs the Maestro flows on GitHub's iOS simulator on every main push,
  which gates `release --ship`, and on a pull request only when a native
  dependency moved or it has the `ios` label (adding it starts them): put it on
  anything that changes the player, a native module or an iPhone-only layout.
  For local development on Linux the iPhone debug app builds and runs on the
  x86Sim phone `sabeel`: `scripts/dev.sh ios`, then `npx sabeel-ci iphone-linux
  doctor|start|build|app` and `x86sim` to drive it. The machine rules, setup and
  timings live in `ci-tools` README "An iPhone on Linux" and "This machine";
  the LMS's own steps are in `docs/DEV-TOOLING.md` ("The iPhone app on Linux");
  the signed release build and Mac simulator runbook are in `docs/IOS-BUILD.md`.
  The simulator shares this machine's loopback, so `127.0.0.1` reaches the
  emulators and the media store as is.
- Dead code: `npm run knip` (CI-enforced). It fails on unused files, exports and
  dependencies — which is why infrastructure is added **with its first consumer**,
  not ahead of it. Suppressing knip to keep unused scaffolding would make the audit
  lie, and an audit that reports nothing is worse than no audit.
- **CI runs on every push to main and every pull request** (`ci.yml`), with
  CodeQL, the pre-merge builds (`premerge.yml`) and the native flows
  (`native.yml`) beside it; all four gate a merge (`docs/GITHUB-ACTIONS.md`).
  Run the local loop before pushing a branch rather than waiting on CI for it
  — `npx sabeel-ci check-app && npm run lint
  && npm run typecheck && npm run knip && npm test && npm run test:emulator &&
  npm run test:screens`.
  Nothing deploys on its own: Functions, Hosting and the Play upload are
  started by hand, from this machine or the manual workflows, and the iOS
  workflow's TestFlight job uploads only when started by hand, under the same
  go-ahead as any release (Faisal, 2026-10-15).
- **The CI, release, emulator and device tooling is shared** with the sibling
  apps: `@sabeel-institute/ci-tools`, pinned to a commit in
  `package-lock.json`, this app's settings in `ci-tools.json`, run as `npx
  sabeel-ci <command>` (its README lists them). The workflows in
  `.github/workflows/` are rendered from it and never edited here; a change
  goes into ci-tools by pull request, then the pin moves (`npm install
  --save-dev github:Sabeel-Institute/ci-tools#<commit>`) and `npx sabeel-ci
  workflows` renders it. `scripts/` holds this app's own tools only.
- **Releases.** The version is written once, `expo.version` in
  `app/app.json`; Android's versionCode (computed by `build.gradle`) and the
  iPhone build number (written by the release tool) are both
  `major * 1000000 + minor * 1000 + patch`. `npx sabeel-ci release X.Y.Z
  --notes <entry>`
  opens the release pull request with the version and its deploy-log entry
  (`docs/PHASE_STATUS.md`, "Deploy log"); once it is merged and Faisal says
  go, `npx
  sabeel-ci release --ship` on main publishes the bundle CI built from that
  commit to Play internal testing, cold-starts the APK Play signs and tags the
  GitHub release with it, building and signing nothing locally; then Deploy
  Web, and TestFlight from the tag (`gh workflow
  run ios.yml --ref vX.Y.Z -f testflight=true`). The recipe is
  `docs/DEPLOY.md`, "Cutting a release".
- **If a suite fails, first ask whether it fails on stashed changes too.** A
  clean-HEAD repro means the cause is environmental — usually a leftover emulator
  (`npm run emulators:free`) — not your diff.

## Verification — what counts as evidence

**Look at the screenshot.** Correct hex values in `palette.ts` survive right up
until you look at the rendered screen; contrast misuse and layout gaps pass every
code-level check. Never claim a screen works because the code looks right.

**A check that cannot fail is a screenshot generator.** A tour wrapped in a
try/catch that logs and continues reports success either way.

### Test the promise, not the mechanism

**A test that asserts the wrong thing is worse than no test.** No test leaves a
gap somebody may still notice; a passing test that watches the wrong thing
certifies the defect, and every reader after that stops looking. Three fixes in
this repo shipped with tests that passed while the code was wrong, and each was
found by a reviewer reading the test rather than by the test failing.

So, before writing one, say what the code PROMISES a person — in their words —
and assert that:

- **Assert the observable the promise lives in.** Unenrolment promises "the
  student can no longer open the recording", so assert `playbackDenial`, which is
  what withholds the audio — not `assignment.active`, which is the flag it
  happens to read. The delete gate promises "a caller who may not delete destroys
  nothing", so drive the callable's core and assert the ledger rows are still
  there — not that a guard threw. Asserting the flag left "cascade first, check
  second" passing; asserting the promise fails it.
- **Choose the mutation from the intent.** Not "what line can I delete and see
  red", but "what wrong behaviour would a reader still ship with this green".
  Then check that mutation actually fails.
- **A fixture that cannot arise in production tests nothing.** A recording with
  no session, an active grant on a draft, a completion written where one already
  exists: each of those made a test pass for a reason the app can never produce.
- **When a property genuinely cannot be tested, say so in the test file** and
  assert what can be. A behavioural test that would pass either way is the thing
  this section exists to prevent.

### The browser is the default surface for verification

**Prove a change on the web app unless it touches a seam a browser cannot
reach.** `npm run test:e2e` drives the real web build and `npm run test:screens`
sweeps every screen of both populations at five widths — between them they cover
almost everything, and they are faster and far more repeatable than a human on an
emulator. That is the default for layout, flows, rules, data and copy.

**`npm run test:screens` is the sweep**, and CI runs it beside `test:e2e` on
every pull request; run it before every commit that touches a screen. Every screen of both populations at five widths straddling
`CONTENT_MAX_WIDTH` — which it reads out of `app/src/theme/index.ts` rather than
restating — asserting that the
page never scrolls sideways, that nothing is clipped by the right edge, that no
two same-layer controls overlap, that every screen has a way out (Back on a
pushed screen, the bar on a tab root), and that the content column settles on one
of the declared maxima and centres. Targets under 44px are reported, never
failed. Screens with an editor OPEN are toured as their own screens, because the
rows a session editor or a ledger override adds exist in no other state and 320px
is where they run out of room.

It is not a substitute for looking: it says a layout is not broken, never that it
is good. Read `shots/screens/` after a change to a shared component or the theme
— CI uploads them on failure.

### The Android emulator is reserved for the seams a browser cannot reach

Not for routine layout work. Use it for:

| Seam | Why the browser cannot cover it |
|---|---|
| **Audio** | Background playback, the foreground service, lock-screen controls, seek and rate — the core of this product, and none of it is web-equivalent |
| **Offline** | The download store and the offline outbox |
| **Flex shrink / wrap / overflow** | Yoga ≠ CSS — Yoga defaults `flexShrink` to **0** |
| **Keyboard / IME** | Emulators misreport IME insets; edge-to-edge makes `Keyboard` events no-ops |
| **Gestures** | Long-press and swipe have no web path |
| **Native modules** | FCM/push, document picker, sharing |
| **Safe area / insets** | No browser equivalent |

Plus **before a release**, and whenever Faisal asks. That pre-release pass is
mandatory, not optional.

**Run the device pass yourself; never hand Faisal a checklist the AVD can
run.** `npx sabeel-ci native-e2e` already runs part of its debug half as
Maestro flows, on every main push in CI too, and on an iPhone simulator with
`--ios` (`docs/DEV-TOOLING.md`, "Native flows"). Nearly every "test it on a phone" step has a stand-in here, at
conditions a phone at home cannot give: a slow connection (a throttling proxy —
the emulator ignores its own speed setting), the lock screen and its
controls, an app killed mid-play, offline, a second device beside a browser,
another time of day. On 2026-10-15 a device checklist went to Faisal, who had
no slow connection to test with; the same list on the AVD ran every step but
one and found a bug before release. Ask him only for what has no stand-in (a
real network's behaviour, physical sensors, a staff Google sign-in on the
device), and tell him which steps already ran. Techniques: the skill's
"Device tests without a device"; this project's specifics: `docs/DEV-TOOLING.md`,
"The device pass on the AVD".

**One phone at a time on this machine.** Every app's sessions share it, and
`tb_emu` is the one AVD all three repos default to. `npx sabeel-ci emulator
headless` (and `window`) refuses while any Android emulator, an iPhone
simulator or the films' narration runs, and names what runs and the
directory it was started in; `npx sabeel-ci emulator list` shows the same
without booting anything. What runs may be another session's: use it, or ask
before stopping it. Pass `--user-override` only when the user has asked, in
this conversation, to run more than one at once. Start an emulator through
`sabeel-ci emulator`, never with the `emulator` program directly, which skips
the check. A live adb server does **not** mean an emulator runs: `adb
devices` starts one as a side effect. The machine's memory, earlyoom and the
rest of the rules: ci-tools' README, "This machine".

**Why this is safe, and exactly where it is not.** react-native-web resolves
flexbox through the browser's engine, so a narrow viewport tests *your layout
intent* but not *Yoga's behaviour*. This repo owns the documented proof: a button
shrank below its basis on a real device and **never reproduced under
react-native-web at any of 12 widths** — it is a Yoga behaviour
(`docs/PHASE_STATUS.md` 2026-07-24). The same run also caught a control sitting
outside its confirmation wrapper, invisible on web because that check ran in a
state where the button was not rendered: **a state-dependent control needs its
assertions in that state.**

Note this project's audio seam is unusually wide, so it leans on the emulator
more than its siblings do. That is a property of the product, not a licence to
skip the browser check.

**Two traps when you do run native:**

- **`BUILD SUCCESSFUL` is not proof the APK installed.** If the AVD drops during
  the run, yesterday's build stays on the device and every screenshot after it is
  a lie. Confirm with
  `adb shell dumpsys package com.sabeelinstitute.lms.debug | grep versionName`
  against `expo.version` in `app/app.json`, which `build.gradle` reads for both
  `versionName` and `versionCode` (`android/` is committed, not prebuilt, and
  `npx sabeel-ci check-app` refuses a `build.gradle` that states a version of
  its own).
- **A native debug build takes `EXPO_PUBLIC_*` from the environment that started
  METRO**, not from the APK. If a flag looks unset, restart Metro with `--clear`.

**The AVD needs hardware virtualization and a VM may not have it.**
`emulator -accel-check` is authoritative; without it the AVD still boots in
software at ~805 s and ~14 s per screenshot, which retires the screenshot loop
while leaving input usable. Builds are unaffected — Gradle needs no KVM.
`check-host.sh` in the skill's `tools/` gives the verdict.

**A rules test that only asserts denials must be shown to fail when the rules are
opened.** `assertFails` passes when an operation fails for *any* reason, including
a broken connection — so flip the rule to `if true`, watch the suite go red, and
flip it back. Done for the Phase 0 baseline; do it again whenever the rules change
shape.

## Secrets (zero tolerance)

NEVER ask for, accept, or echo real API keys/DSNs/tokens in chat; never hardcode
them. Server secrets: when the value is in a file on this machine, set it
yourself with `firebase functions:secrets:set NAME --data-file <file>`, never
printing it (Faisal's decision, 2026-10-15); a value only Faisal has, output the
exact command for him to run. Every secret file on this machine is
copied into `~/.config/secrets-vault/` (`docs/SECRETS.md`): add a new one
there, with `vault.sh collect`. Client-side non-secrets (Firebase web config) are
committed by design — rules are enforced server-side. Client DSNs go in gitignored
`.env.local` (key names only in docs). **Zoom credentials live only in Secret
Manager, never in the app bundle.**

## Division of labor

- Agent: all code, rules, indexes, tests, emulator runs, CI, exact click-by-click
  console checklists, diagnosing pasted logs.
- Faisal only: third-party consoles (Firebase/GCP/Sentry/Zoom, Play Console,
  App Store Connect), OAuth/SHA-1 registration, App Check registration, IAM
  grants, anything with production secrets. Everything Faisal must do himself is tracked in `TODO.md` — keep it
  current.
- **iOS builds and TestFlight uploads run on GitHub** (`ios.yml`, started by
  hand or through the API; `docs/IOS-BUILD.md`, "Builds on GitHub"), and the
  Native workflow runs the simulator flows there. There is no project Mac.
  TestFlight builds are made by `ios.yml` from the release tag and upload
  under the same go-ahead as any release; the build number is the version's
  code, so each version reaches TestFlight once.

## Conventions

- **`main` takes changes by pull request only, merged with Faisal's
  account.** Once what a change does has been decided, the agent merges its
  pull request when the required checks pass, the release pull request
  included; shipping to users (`npx sabeel-ci release --ship`, the deploys,
  TestFlight) waits for his go-ahead (Faisal, 2026-12-03). Nobody pushes to `main` directly, admins included; force-push and deletion
  are blocked. The ruleset "main: only the owner merges" lets the
  organization owner (Faisal) update `main` through a pull request and no
  other way, and "main: verified pre-merge builds" requires CI, CodeQL, the
  pre-merge builds and the native flows to pass (on the pull request's merge
  with main; the branch need not be up to date). The agent's commits, made
  with his account, go on a branch and land through a pull request like
  anyone else's. Collaborators' pull requests also need the code owner's
  approval (`.github/CODEOWNERS`).
- **Commit at phase boundaries** (see `docs/PHASE_STATUS.md`); work autonomously
  within a phase. Before ANY significant install (global/system/major framework),
  ask first; routine project-local npm deps of the locked stack are fine.
- All repo artifacts (docs, plans, protocols) live in this repo.
- User-visible changes ship with their documentation, in the same batch as the
  code.
- **The ESLint rules that are not style**, and should not be relaxed: no hardcoded
  colours under `app/**` (exempting `app/src/theme/**`), and no `onSnapshot`
  import outside `app/src/liveQuery.ts`. Hand-rolled subscription state persists
  across dependency changes, showing the previous query's results under the new
  one on a slow connection — that cost the sibling time-tracker a week. Two files
  are exempt: `liveQuery.ts` itself, and `session.ts`, which subscribes inside
  `onAuthStateChanged` rather than a hook.
- **Behaviour under a hurried hand is a convention, not a per-screen choice.**
  Every action button runs through `useOneAtATime` (`app/src/oneAtATime.ts`): a
  `busy` state is a frame late, and a double tap created two assignments and
  showed refusals over writes that had worked. A screen holding unsaved or
  in-flight work uses `useLeaveGuard` (`components/LeaveGuard.tsx`), which sees
  Back, Android back, browser back and a tab press, and puts the address back
  when it holds a screen. Save-as-you-type goes through `createAutosave`
  (`app/src/autosave.ts`): ordered, flushed before moving on, never dropped on
  leaving. Parent links go UP (`up()` in `App.tsx`), never push a second copy.
- **Every icon is `Icon` from `app/src/icons`, whose font holds only the
  glyphs in `names.json`** (Material Icons' names; ci-tools' README, "Icons").
  The stock font is 156 KB over the wire, which a slow connection can miss
  within the 12 s `@expo/vector-icons` allows, leaving every icon blank; and
  on the web `index.ts` starts loading the font before anything renders
  (`iconFont.web.ts`), so no icon waits on that check. To
  add one: put its name in `names.json`, then `npx sabeel-ci icons`. A name
  missing from the list fails typecheck, a font that lags the list fails
  `icons.test.ts`, and importing a stock set fails lint.
- **A tapped notification opens its subject.** Each message carries a `path`
  built by `pushPaths` in `@sabeel/shared`, and `app/src/linkPaths.test.ts` holds
  every one to the route tables. Never name an FCM data key `body`: expo-
  notifications reads it as the whole payload. On the web the service worker
  (`app/public/firebase-messaging-sw.js`, no Firebase SDK, no outside script)
  shows every push and handles the click: an open tab is posted the path
  (`pushTaps.web.ts`) and focused, otherwise a new tab opens at `/<path>`.
  `functions/test/unit/firebaseMessagingSw.test.ts` and `npm run
  test:e2e:push` hold every message to it.
- **Old data is migrated, never accommodated.** A document is read through
  `read()`/`readIfExists()` (`app/src/documents.ts`), typed by its collection,
  and ESLint allows `.data() as` nowhere else in the app. Every field of every
  document type the app reads is listed `required` or `optional` in
  `documentShapes` (`@sabeel/shared`) — a type and its list that disagree fail
  to compile — and `npm run check:documents` reads every live document against
  them: run it before a release and after a migration, and migrate whatever it
  reports instead of reading around it. A browser's persistent cache can still
  hold a document from before a migration for a moment (a recording without
  `media` blanked the live site that way), so every screen sits in
  `ScreenBoundary` (the stack's `screenLayout`): one that cannot be drawn says
  so, the bar works, and Try again draws the server's copy. The cache is never
  cleared to avoid this: on the web it is where unsent completions and
  listening progress wait. It is cleared at sign-out once nothing is left to
  send (`afterSignOut`), so a shared browser keeps nothing of the last person.
- Never `git add` a binary. APKs are versioned GitHub Release assets in
  `Sabeel-Institute/lms`; testers install through Play internal testing.
