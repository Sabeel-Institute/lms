# Sabeel Institute LMS: rules for agents

The learning management system for Sabeel Institute's adult classes:
attendance, recordings that students who missed a class play in the app,
assignments and grades. One Expo codebase (`app/`) for Android, iPhone and web;
Firebase (`functions/`, Firestore) behind it; media in Cloudflare R2, copied
from Zoom by a Worker (`cloudflare/media-copier`); shared types and rules in
`packages/shared`. Faisal is the developer; the institute's staff are its
admins and managers.

These rules always hold. The rest is in `docs/`, one file per kind of job:
**read the file for your job before you start it.**

## Read first

| Before you | Read |
|---|---|
| Change what the product does, who may do it, or what is stored | `docs/INVARIANTS.md` (its entry), `docs/PRODUCT_BRIEF.md` |
| Write app or server code | `docs/CONVENTIONS.md` |
| Run, build or test anything | `docs/DEVELOPING.md` |
| Write a test, or say that something works | `docs/VERIFYING.md` |
| Debug anything on this stack (Expo, react-native-web, Firebase, push, builds, emulators) | `node_modules/@sabeel-institute/ci-tools/docs/README.md`, then the one guide it names |
| Change sign-in, accounts, what people post, privacy or signing | `node_modules/@sabeel-institute/ci-tools/docs/stores/decisions.md`, `docs/STORE-RELEASE.md` |
| Change colours, type or icons | `docs/BRAND.md` |
| Touch the assistants' server | `docs/MCP.md` |
| Release or deploy | `docs/DEPLOY.md`, `docs/GITHUB-ACTIONS.md`; iPhone: `docs/IOS-BUILD.md` |
| Use a script, or chase a failure that may be the machine's | `docs/DEV-TOOLING.md` |
| Handle a key or a password | `docs/SECRETS.md` |
| Ask what is done, decided or left | `docs/PHASE_STATUS.md`, `TODO.md`; the plans in `docs/plans/` |

## Real people's records

- **This repository's project, `oursabeel-lms`, holds the institute's real
  records.** Nothing may invent or wipe data there. Test on the emulators, or
  with the test-alpha accounts and the App Review class, which belong to no
  real class.
- **Never point a command from this checkout at `sabeel-class-recordings`**,
  the retired project, but for reading it with `seed-from-legacy`.
- **Push notifications reach nobody** (`NOTIFY_AUDIENCE=` empty in
  `functions/.env.oursabeel-lms`) until Faisal says to send them to `everyone`.
  Try them on the emulators, or live with Faisal's own account, asking him what
  arrived.
- **This repository is public.** No keys, no personal data, no test account's
  details.
- **Never ask for, accept or echo a real key, DSN or token in chat, and never
  hardcode one.** When a server secret is in a file on this machine, set it with
  `firebase functions:secrets:set NAME --data-file <file>`, never printing it; a
  value only Faisal has, give him the command. A new secret file is copied to
  `~/.config/secrets-vault/` with `vault.sh collect`. Zoom's credentials live
  only in Secret Manager.

## What must stay true

One line each; `docs/INVARIANTS.md` has the whole of each, with why. Do not
change one silently.

- Audio and video stay as the class made them; nothing is transcoded.
- Being marked **excused** is the whole of what makes listening required: one
  `assignments` document gives access and requires it, until the due date.
- A recording given to one student is optional and counted nowhere.
- A session has a due date, and nothing writes one already past.
- The deadline is enforced where the audio's link is made (`getPlaybackUrl`),
  not in the rules.
- Every staff member reads every course. Changing one is for its own teachers
  and admins; any teacher may add a student to a running course, never remove.
- An AI assistant reads as the staff member who connected it, and changes
  nothing.
- A handout is open while the student is enrolled and the class runs; a join
  link is written to no history.
- Students never read a session: their own mark is copied to
  `attendanceRecords`.
- The student says a recording is complete; playback is evidence, not the gate.
- Media links expire (12 hours), from a private bucket. Never a public link,
  and never media through a Function.
- Staff sign in with Google on `oursabeel.com` and an admin's approval; only
  students have passwords. Checked on the server.
- **The phone apps never create an account, and no screen in them says where to
  get one.**
- Disable, archive, unpublish; do not delete. Deleting listening history is an
  admin's, confirmed and audited; the few exceptions are listed.
- The institute's rules are agreed to before the app; reports go by email.
- Adults are spoken to as adults: required, listen by, missed, completed. Never
  childish, punitive or shaming.
- Brand colours are fixed, one light theme, no dark mode, no colour hardcoded
  outside `app/src/theme/`.

## Writing code

- Greenfield: old data is migrated, never accommodated, and `npm run
  check:documents` reads the live documents against their types.
- Do not relax the ESLint rules on hardcoded colours, `onSnapshot` outside
  `app/src/liveQuery.ts`, or `.data() as`: each is an incident.
- Every action button goes through `useOneAtATime`; unsaved work through
  `useLeaveGuard`; save-as-you-type through `createAutosave`; icons through
  `Icon`.
- The project's identity is in `packages/shared/src/constants.ts`, the version in
  `app/app.json`, the ports in `ci-tools.json`. State none of them elsewhere.
- Rich text and the assistants' sign-in are app-kit's; CI, release and device
  tooling is ci-tools'. Change them there by pull request, then move the pin.
  `.github/workflows/` is rendered: never edit it here.
- What is learned about the stack goes into ci-tools' guides, in the same batch
  as the fix; what is true only here, into `docs/`.
- A user-visible change ships with its documentation, the manual's included.
- Never `git add` a binary.

## Proving it

- **Look at the screenshot.** Never say a screen works because the code looks
  right.
- **Test the promise, not the mechanism:** say what the code promises a person,
  assert that, and see the test fail on the wrong behaviour first.
- **The browser is the default place to check** (`npm run test:e2e`, `npm run
  test:screens`). The Android emulator and the iPhone simulator are for what a
  browser cannot show: audio, offline, native layout, keyboard, gestures, push.
- **Run the device pass yourself.** Ask Faisal only for what has no stand-in
  here, and say which steps already ran.
- **One phone at a time on this machine**, started with `npx sabeel-ci emulator`
  or `iphone-linux`, never directly. What runs may be another session's: ask
  before stopping it.
- When a suite fails, first ask whether it fails without your change: a
  leftover emulator is the usual cause (`npm run emulators:free`).

Before pushing a branch:

```sh
npx sabeel-ci check-app && npm run lint && npm run typecheck && npm run knip \
  && npm test && npm run test:emulator && npm run test:screens
```

## Landing and shipping

- **`main` takes pull requests only.** Once what a change does is decided, merge
  it when the required checks pass, the release pull request included.
- **Shipping to people waits for Faisal's go-ahead**: `npx sabeel-ci release
  --ship`, every deploy, TestFlight. Nothing deploys on its own.
- Commit at phase boundaries: a 50-character imperative subject, a body wrapped
  at 70.
- Ask before a significant install (global, system, a major framework); a
  project's ordinary npm packages are fine.
- **Yours:** code, rules, indexes, tests, emulator runs, CI, click-by-click
  checklists for a console, reading pasted logs.
- **Faisal's:** third-party consoles, OAuth and signing registrations, App
  Check, IAM grants, anything with a production secret. It is tracked in
  `TODO.md`; keep it current.
