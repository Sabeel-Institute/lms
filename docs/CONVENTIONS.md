# Conventions

How code, data and changes are written here. Read the entry for what you are
touching.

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
