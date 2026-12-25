# What must stay true

The product's rules, each decided, with its reason. Do not change one
silently: read its entry before changing anything it touches, and change the
entry in the same batch as the code. `AGENTS.md` lists them in a line each; this
is the full statement. The decisions behind them and the data model:
[PRODUCT_BRIEF.md](PRODUCT_BRIEF.md).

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
