# What counts as evidence

Before writing a test, choosing where to check a change, or saying that
something works.

**Look at the screenshot.** Correct hex values in `palette.ts` survive right up
until you look at the rendered screen; contrast misuse and layout gaps pass every
code-level check. Never claim a screen works because the code looks right.

**A check that cannot fail is a screenshot generator.** A tour wrapped in a
try/catch that logs and continues reports success either way.

## Test the promise, not the mechanism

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

## The browser is the default surface for verification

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

## The Android emulator is reserved for the seams a browser cannot reach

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
device), and tell him which steps already ran. Techniques: ci-tools'
`docs/stack/device-tests.md`; this project's specifics: `docs/DEV-TOOLING.md`,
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
`check-host.sh` in ci-tools' `tools/` gives the verdict.

**A rules test that only asserts denials must be shown to fail when the rules are
opened.** `assertFails` passes when an operation fails for *any* reason, including
a broken connection — so flip the rule to `if true`, watch the suite go red, and
flip it back. Done for the Phase 0 baseline; do it again whenever the rules change
shape.
