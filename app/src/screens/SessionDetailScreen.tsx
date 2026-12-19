import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import {
  INSTITUTE_TIMEZONE,
  allowedTransitions,
  hasLedger,
  isDiscardable,
  isOverdue,
  itemLabel,
  publishBlockers,
  startingItem,
  todayInZone,
  unbreakableDate,
  type AttendanceStatus,
  type MediaItem,
  type RecordingStatus,
} from '@sabeel/shared';
import {
  Button,
  Card,
  ConfirmDanger,
  Empty,
  Field,
  IconButton,
  Notice,
  Row,
  Screen,
  SectionTitle,
  StatusChip,
} from '../components/ui';
import { Sheet, SheetOption } from '../components/Sheet';
import { DateField } from '../components/DateField';
import {
  clearAttendance,
  deleteSession,
  submitAttendance,
  updateSession,
  useSessionState,
  type SessionRow,
} from '../sessions';
import {
  deleteRecording,
  editRecordingMedia,
  removeRecordingMedia,
  setRecordingStatus,
  useRecordingState,
  type RecordingRow,
} from '../recordings';
import { UploadPanel, useUploads } from '../components/UploadPanel';
import { useLeaveGuard } from '../components/LeaveGuard';
import { useOneAtATime } from '../oneAtATime';
import { MediaList } from '../components/MediaList';
import { retryZoomImport } from '../zoom';
import { sortByName, useRosterState, type CourseRow, type EnrollmentRow } from '../structure';
import { useWhoLosesIt } from '../given';
import { namesList } from '../givenWords';
import { useStudentsState } from '../students';
import { useWide } from '../useWidth';
import { getTheme, spacing } from '../theme';
import { errorText } from '../errors';
import { attendancePayload, registerMark } from '../attendanceRegister';
import { useMayEdit } from '../courseAccess';

const t = getTheme();
const NO_ROSTER: EnrollmentRow[] = [];
const STATUSES: AttendanceStatus[] = ['present', 'absent', 'excused'];
const STATUS_LABEL: Record<AttendanceStatus, string> = {
  present: 'Present',
  absent: 'Absent',
  excused: 'Excused',
};

/**
 * Staff: one session — attendance and its recording.
 *
 * Attendance is the point: mark who was there, submit, and the EXCUSED are
 * assigned the recording. That one document is both the access grant and the
 * requirement, so present and absent students are granted nothing and cannot
 * open it. "Everyone must listen" is said by excusing everyone.
 */
export function SessionDetailScreen({
  sessionId,
  cls,
  isAdmin,
  onOpenCourse,
  onDeleted,
  onOpenLedger,
  onPlay,
  onImportZoom,
}: {
  sessionId: string;
  cls: CourseRow;
  isAdmin: boolean;
  onOpenCourse: () => void;
  /** The session is gone, deleted from here. */
  onDeleted: () => void;
  onOpenLedger: (recording: RecordingRow) => void;
  onPlay: (recording: RecordingRow, session: SessionRow, itemId?: string) => void;
  onImportZoom: (session: SessionRow) => void;
}) {
  const sessionState = useSessionState(sessionId);
  const session = sessionState.value;
  const recordingState = useRecordingState(session?.recordingId ?? null);
  const recording = recordingState.value;
  const [editing, setEditing] = useState(false);
  // Staff who do not teach the course read the session and play its
  // recording; the register, the recording's state and its files are its
  // own staff's to change.
  const mayEdit = useMayEdit(cls);

  // Deleting a session leaves you standing on it, and a URL can point at one
  // that is already gone — so say which of the two this is rather than showing
  // a spinner that never resolves.
  if (!session) {
    return (
      <Screen parent={{ label: cls.name, testID: 'up-to-course-from-session', onPress: onOpenCourse }}>
        <Empty>
          {sessionState.resolved
            ? 'That session is not available. It may have been removed.'
            : 'Loading…'}
        </Empty>
      </Screen>
    );
  }

  return (
    <Screen
      title={session.title}
      parent={{ label: cls.name, testID: 'up-to-course-from-session', onPress: onOpenCourse }}
      subtitle={`${session.date} · excused students have until\u00A0${unbreakableDate(session.dueDate)}`}
      // READ, not `list`. This screen is a register and a set of notes, both of
      // which are read one line at a time; the list width put every name and its
      // control 470px apart. The roster's three-way control is 330px wide, which
      // fits the reading column with room for the longest name in the institute.
      width="read"
      actions={
        editing || !mayEdit ? undefined : (
          <IconButton testID="session-edit" icon="edit" bare label="Edit session" onPress={() => setEditing(true)} />
        )
      }
    >
      {editing ? (
        <SessionEditor session={session} onDeleted={onDeleted} onClose={() => setEditing(false)} />
      ) : session.notes ? (
        // Only when there are some: a card saying "No notes" is a card about
        // nothing, on the screen staff open every class.
        <Card>
          <Text style={styles.notes}>{session.notes}</Text>
        </Card>
      ) : null}
      <AttendanceSection session={session} recording={recordingState} cls={cls} mayEdit={mayEdit} />
      <RecordingSection
        session={session}
        recording={recording}
        cls={cls}
        mayEdit={mayEdit}
        checking={!recording && session.recordingId !== null && !recordingState.resolved}
        isAdmin={isAdmin}
        onOpenLedger={onOpenLedger}
        onPlay={onPlay}
        onImportZoom={onImportZoom}
      />
    </Screen>
  );
}

// ---------------------------------------------------------------- editor --

/**
 * The session's title, dates and notes, and Delete under them.
 *
 * MOUNTED WHEN IT OPENS, so the form is seeded then, not when the screen
 * loaded. Save writes all four fields back at once, so a form still holding
 * what the session said an hour ago would silently revert every change made
 * since — including another staff member's.
 */
function SessionEditor({ session, onDeleted, onClose }: { session: SessionRow; onDeleted: () => void; onClose: () => void }) {
  const [title, setTitle] = useState(session.title);
  const [date, setDate] = useState(session.date);
  const [dueDate, setDueDate] = useState(session.dueDate);
  const [notes, setNotes] = useState(session.notes);
  const { active: busy, run: once } = useOneAtATime();
  const [error, setError] = useState<string | null>(null);
  const dirty =
    title.trim() !== session.title ||
    date !== session.date ||
    dueDate.trim() !== session.dueDate ||
    notes !== session.notes;
  const inFlight = useRef<Promise<boolean> | null>(null);
  const leaveRequested = useRef(false);
  const guard = useLeaveGuard({
    when: dirty || busy !== null,
    settle: async () => {
      const flight = inFlight.current;
      if (!flight) return false;
      leaveRequested.current = true;
      return flight;
    },
    prompt: busy !== null
      ? {
          title: 'The change has not saved yet',
          message: 'Leave this session and lose the change?',
          stay: 'Stay',
          leave: 'Leave',
        }
      : {
          title: 'Discard your changes?',
          message: 'Your changes to this session are not saved.',
          stay: 'Keep editing',
          leave: 'Discard',
        },
  });

  const run = (key: string, fn: () => Promise<(() => void) | void>) =>
    void once(key, async () => {
      setError(null);
      let done!: (ok: boolean) => void;
      inFlight.current = new Promise<boolean>((resolve) => {
        done = resolve;
      });
      try {
        const then = await fn();
        done(true);
        if (!leaveRequested.current) {
          guard.leaveFreely();
          then?.();
        }
      } catch (e) {
        setError(errorText(e));
        done(false);
      } finally {
        inFlight.current = null;
        leaveRequested.current = false;
      }
    });

  return (
    <>
      {guard.element}
      <Card>
        {error ? <Notice tone="error">{error}</Notice> : null}
        <Field label="Title" value={title} onChangeText={setTitle} autoCapitalize="words" />
        <DateField label="Date" value={date} onChange={setDate} />
        <DateField label="Due by" value={dueDate} onChange={setDueDate} />
        <Field label="Notes (everyone with access sees these)" value={notes} onChangeText={setNotes} multiline />
        <ConfirmDanger
          // Only an EMPTY session: one with a recording is never deleted, and one
          // with attendance has it cleared first.
          enabled={!session.recordingId && session.attendanceSubmittedAt === null}
          label="Delete session"
          confirmLabel="Delete permanently"
          warning="Delete this session? It has no attendance and no recording. This can't be undone."
          busy={busy === 'del'}
          testID="session-delete"
          confirmTestID="session-delete-confirm"
          onConfirm={() =>
            run('del', async () => {
              await deleteSession({ sessionId: session.id });
              return onDeleted;
            })
          }
        >
          <Row>
            <Button
              // The editor's own handle: nothing else on this screen identifies
              // the editing state to a test.
              testID="session-save"
              label="Save"
              busy={busy === 'save'}
              onPress={() =>
                run('save', async () => {
                  await updateSession({
                    sessionId: session.id,
                    title: title.trim(),
                    date,
                    dueDate: dueDate.trim(),
                    notes,
                  });
                  return onClose;
                })
              }
            />
            {/* Quiet, like a sheet's dismiss. Filled, it was the loudest control
                in an editor whose Save is the reason the editor is open. */}
            <Button testID="session-cancel" label="Cancel" variant="quiet" onPress={onClose} />
          </Row>
        </ConfirmDanger>
      </Card>
    </>
  );
}

// ------------------------------------------------------------ attendance --

function AttendanceSection({
  session,
  recording: recordingState,
  cls,
  mayEdit,
}: {
  session: SessionRow;
  recording: { value: RecordingRow | null; resolved: boolean };
  cls: CourseRow;
  /** False: the submitted register is shown, and nothing marks or clears it. */
  mayEdit: boolean;
}) {
  const recording = recordingState.value;
  const wide = useWide();
  // `null` until the roster listener answers: "Enrol students first" is a
  // claim about the class, and the register said it on every cold load.
  const rosterState = useRosterState(session.courseId);
  const roster = rosterState ?? NO_ROSTER;
  // NAMES BEFORE ROWS: drawn first, the register was account ids in id order,
  // re-sorted by name a moment later under the finger marking it.
  const students = useStudentsState(true);
  const listed = rosterState !== null && students !== null;
  const nameByUid = useMemo(() => {
    const m = new Map<string, string>();
    for (const s of students ?? []) m.set(s.uid, s.displayName);
    return m;
  }, [students]);
  // Sorted by name: this is a register, marked by hand, once per student.
  const activeUids = useMemo(
    () =>
      sortByName(
        roster.filter((e) => e.active),
        (e) => nameByUid.get(e.studentUid) ?? e.studentUid,
      ).map((e) => e.studentUid),
    [roster, nameByUid],
  );

  // Local marks: default present, seeded from a prior submit. Cleared whenever
  // the submitted attendance changes underneath us (a second staff member
  // submitting, or our own submit landing) so the screen shows what was actually
  // recorded rather than silently keeping stale local edits on top of it.
  const [marks, setMarks] = useState<Record<string, AttendanceStatus>>({});
  useEffect(() => {
    setMarks({});
  }, [session.attendanceSubmittedAt]);
  // A submitted register leaves a student who joined since UNMARKED — see
  // `attendanceRegister`; a new one starts everyone as Present.
  const statusOf = (uid: string) => registerMark(session, marks, uid);
  const setStatus = (uid: string, s: AttendanceStatus) =>
    setMarks((m) => ({ ...m, [uid]: s }));
  // "Everyone must listen" is now said by EXCUSING everyone: excused is the only
  // mark that opens a recording, so marking the room absent would grant nobody
  // anything. The old "Mark all absent" did the opposite of what it promised
  // once the policy changed.
  const markAllExcused = () =>
    setMarks(Object.fromEntries(activeUids.map((uid) => [uid, 'excused' as AttendanceStatus])));

  const { active, run: once } = useOneAtATime();
  const busy = active !== null;
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  // MARKS NOT YET SUBMITTED ARE WORK. Back or a tab dropped them without a
  // word, and the register came back with everyone as they were.
  const unsubmitted = Object.entries(marks).some(([uid, s]) => s !== registerMark(session, {}, uid));
  const leaveGuard = useLeaveGuard({
    when: unsubmitted,
    prompt: {
      title: 'The register is not submitted',
      message: 'The marks you have made here are not saved until you submit them.',
      stay: 'Stay',
      leave: 'Leave without them',
    },
  });

  /*
   * A CORRECTION THAT CLOSES THE RECORDING TO SOMEONE PLAYING IT ASKS FIRST
   * (owner, 2026-11-11), naming them: taking Excused from a student whose date
   * is still ahead stops their recording at once, unless they also hold it
   * given. Read from the register as it would be submitted, against the one
   * on the server; until those reads answer, a correction asks anyway, and
   * the sentence follows them while it is open, as Archive's does. The
   * confirm closes if a colleague submits underneath it, since the marks it
   * would send are cleared then.
   */
  const who = useWhoLosesIt(session, recordingState, cls, todayInZone(INSTITUTE_TIMEZONE));
  const correcting = session.attendanceSubmittedAt !== null;
  const losing = !correcting ? [] : who === null || who === 'unchecked' ? who : who.closes(attendancePayload(session, activeUids, marks));
  const losingNames = Array.isArray(losing) && who && who !== 'unchecked' ? namesList(losing.map(who.nameOf)) : '';
  /** Open: the register's submitted time as it was when the confirm opened. */
  const [confirm, setConfirm] = useState<{ at: number | null } | null>(null);
  /** Open: the submission Clear was opened on, refused if a colleague submits meanwhile. */
  const [clearAt, setClearAt] = useState<number | null>(null);
  const submitNow = () =>
    void once('submit', async () => {
      setError(null);
      setInfo(null);
      try {
        const attendance = attendancePayload(session, activeUids, marks);
        const res = await submitAttendance({ sessionId: session.id, attendance });
        setMarks({});
        setConfirm(null);
        setInfo(`Attendance submitted for ${res.marked} student${res.marked === 1 ? '' : 's'}.`);
      } catch (e) {
        setError(errorText(e));
      }
    });
  const submit = () => {
    if (Array.isArray(losing) && losing.length === 0) {
      submitNow();
      return;
    }
    setConfirm({ at: session.attendanceSubmittedAt });
  };
  const title = recording?.title ?? 'the recording';
  const taken = Object.keys(session.attendance).length;
  const submitted = session.attendanceSubmittedAt !== null;
  const nameRow = (uid: string) => (
    <View style={[styles.rosterName, wide ? styles.rosterNameWide : null]}>
      <Text style={styles.rosterNameText}>{nameByUid.get(uid) ?? uid}</Text>
      {statusOf(uid) === null ? (
        <Text style={styles.rosterHint} testID={`att-${nameByUid.get(uid) ?? uid}-unmarked`}>
          Joined after this session — not marked
        </Text>
      ) : null}
    </View>
  );

  return (
    <>
      {leaveGuard.element}
      <SectionTitle>Attendance</SectionTitle>
      <Card>
        {error ? <Notice tone="error">{error}</Notice> : null}
        {info ? <Notice tone="success">{info}</Notice> : null}
        {/* With nobody on the roster there is nothing to mark, so telling someone
            to mark it is just noise — say the one thing they can act on. */}
        <Text style={styles.meta}>
          {!listed
            ? 'Checking the roster…'
            : !mayEdit
              ? submitted
                ? 'Submitted. The students excused must play the recording.'
                : 'Attendance has not been taken yet.'
              : activeUids.length === 0
              ? 'Enrol students in this course first — attendance is taken from its roster.'
              : session.attendanceSubmittedAt
              ? 'Submitted. The students you excused must play the recording. To let anyone else play it, give it to them from its Progress page.'
              : 'Everyone starts as Present — mark who was away, and excuse whoever should listen to the recording. Nothing opens to anyone until you submit.'}
        </Text>
        {!listed ? null : activeUids.length === 0 ? (
          <Empty>No students enrolled in this course yet.</Empty>
        ) : !mayEdit ? (
          // The register as it was submitted, a word per student.
          submitted ? (
            activeUids.map((uid) => {
              const mark = statusOf(uid);
              return (
                <View key={uid} style={[styles.rosterRow, wide ? styles.rosterRowWide : null]}>
                  {nameRow(uid)}
                  {mark ? (
                    <Text testID={`att-${nameByUid.get(uid) ?? uid}-mark`} style={styles.meta}>
                      {STATUS_LABEL[mark]}
                    </Text>
                  ) : null}
                </View>
              );
            })
          ) : null
        ) : (
          <>
            {/*
              ON A WIDE SCREEN THIS IS A REGISTER, not a stack of cards.

              Taking attendance is the teacher's daily job and the step the whole
              product hangs off — nothing is granted to anybody until it is
              submitted — so it is the screen most worth the width. Name above
              control is right on a phone, where 320px cannot hold both; at
              desktop width it doubles the height of a fourteen-student roster
              for nothing and makes the reader's eye travel down two lines per
              student instead of across one. Same markup, one flex direction.
            */}
            <ConfirmDanger
              enabled={confirm === null || confirm.at === session.attendanceSubmittedAt}
              opened={{ open: confirm !== null, close: () => setConfirm(null) }}
              label="Submit attendance"
              confirmLabel="Submit"
              warning={
                !confirm
                  ? ''
                  : losing === null
                    ? `Submit? Checking who can play ${title} right now…`
                    : losing === 'unchecked'
                      ? `Submit? Who can play ${title} right now could not be checked, so this may close it to someone.`
                      : losing.length > 0
                        ? `Submit? ${recording?.title ?? 'The recording'} closes now for ${losingNames}.`
                        : `Submit? Nobody who can play ${title} right now loses it.`
              }
              busy={busy}
              confirmTestID="att-submit-confirm"
              onConfirm={submitNow}
            >
            {activeUids.map((uid) => (
              <View
                key={uid}
                style={[
                  styles.rosterRow,
                  wide ? styles.rosterRowWide : null,
                ]}
              >
                {nameRow(uid)}
                <View style={[styles.segment, wide ? styles.segmentWide : null]}>
                  {STATUSES.map((s) => {
                    const on = statusOf(uid) === s;
                    return (
                      <Pressable
                        key={s}
                        testID={`att-${nameByUid.get(uid) ?? uid}-${s}`}
                        // The most-tapped control in the staff app, and it had
                        // no role at all — one of three mutually exclusive
                        // marks, so `radio` with the student's name on it.
                        accessibilityRole="radio"
                        aria-checked={on}
                        accessibilityLabel={`${nameByUid.get(uid) ?? uid}: ${STATUS_LABEL[s]}`}
                        onPress={() => setStatus(uid, s)}
                        style={[styles.segBtn, on ? styles.segBtnOn : null]}
                      >
                        <Text style={[styles.segText, on ? styles.segTextOn : null]}>
                          {STATUS_LABEL[s]}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            ))}
            <Row>
              <Button testID="att-submit" label="Submit attendance" busy={busy} onPress={submit} />
              <Button
                testID="att-mark-all-excused"
                label="Mark all excused"
                variant="secondary"
                onPress={markAllExcused}
              />
            </Row>
            </ConfirmDanger>
          </>
        )}
        {/* Back to "not taken", for a register on the wrong session. Gone once
            there is a recording: the marks then decide who may play it. */}
        <ConfirmDanger
          enabled={
            mayEdit &&
            session.attendanceSubmittedAt !== null &&
            !session.recordingId &&
            confirm === null &&
            (clearAt === null || clearAt === session.attendanceSubmittedAt)
          }
          label="Clear attendance"
          confirmLabel="Clear it"
          warning={`Clear this attendance? ${taken === 1 ? '1 mark goes' : `${taken} marks go`}, and the session is back to not taken. What was marked stays in the audit history.`}
          busy={active === 'clear'}
          testID="att-clear"
          confirmTestID="att-clear-confirm"
          onOpen={() => setClearAt(session.attendanceSubmittedAt)}
          onClose={() => setClearAt(null)}
          onConfirm={() =>
            void once('clear', async () => {
              setError(null);
              setInfo(null);
              try {
                const at = clearAt ?? (session.attendanceSubmittedAt as number);
                await clearAttendance({ sessionId: session.id, submittedAt: at });
                setInfo('Attendance cleared.');
              } catch (e) {
                setError(errorText(e));
              }
            })
          }
        />
      </Card>
    </>
  );
}

// ------------------------------------------------------------- recording --

function RecordingSection({
  session,
  recording,
  cls,
  mayEdit,
  checking,
  isAdmin,
  onOpenLedger,
  onPlay,
  onImportZoom,
}: {
  session: SessionRow;
  recording: RecordingRow | null;
  cls: CourseRow;
  /** False: the recording plays and nothing changes it. */
  mayEdit: boolean;
  /** The session has a recording, and it has not answered yet. */
  checking: boolean;
  isAdmin: boolean;
  onOpenLedger: (recording: RecordingRow) => void;
  onPlay: (recording: RecordingRow, session: SessionRow, itemId?: string) => void;
  onImportZoom: (session: SessionRow) => void;
}) {
  const { active: busy, run: once } = useOneAtATime();
  const [error, setError] = useState<string | null>(null);
  const uploads = useUploads(session.id, recording);
  // Leaving stops an upload (see `useUploads`), so it is asked first: an
  // hour of video lost to a stray Back is not a thing to do silently.
  const leaveGuard = useLeaveGuard({
    when: uploads.busy,
    prompt: {
      title: 'A recording is still uploading',
      message: 'Leave now and it stops. Files already added are kept; the one on its way is not.',
      stay: 'Stay',
      leave: 'Leave and stop it',
    },
  });

  const run = (key: string, fn: () => Promise<unknown>) =>
    void once(key, async () => {
      setError(null);
      try {
        await fn();
      } catch (e) {
        setError(errorText(e));
      }
    });

  const uploading = uploads.busy;
  // While files are chosen or going, the panel is the card's one task.
  const choosing = uploads.phase !== null;

  return (
    <>
      {leaveGuard.element}
      <SectionTitle>Recording</SectionTitle>
      <Card>
        {error ? <Notice tone="error">{error}</Notice> : null}
        {uploads.pickError ? <Notice tone="error">{uploads.pickError}</Notice> : null}

        {checking ? (
          /*
            NOT "NO RECORDING YET" BEFORE THE RECORDING HAS ANSWERED. On a
            phone that said so, with Upload and Import under it, for nearly two
            seconds on a session whose recording was waiting to be published.
            A file going up stays in view: the first one creates the recording,
            and this is the moment between.
          */
          <>
            <Text style={styles.meta}>Checking the recording…</Text>
            {choosing ? <UploadPanel uploads={uploads} recording={recording} /> : null}
          </>
        ) : !recording ? (
          session.notRecorded ? (
            /*
              ALREADY SETTLED. Saying "no recording yet" under a line that says
              this class was not recorded is the app arguing with itself, so the
              upload and import controls go with it — putting audio here is
              un-marking it, which is the button below.
            */
            <>
              <Text style={styles.meta}>
                This class was not recorded, so no recording is expected. Its attendance is
                still needed.
              </Text>
              {mayEdit ? (
                <Button
                  testID="session-recorded-after-all"
                  label="It was recorded after all"
                  variant="secondary"
                  busy={busy === 'notRecorded'}
                  onPress={() =>
                    run('notRecorded', () =>
                      updateSession({ sessionId: session.id, notRecorded: false }),
                    )
                  }
                />
              ) : null}
            </>
          ) : !mayEdit ? (
            <Text style={styles.meta}>No recording yet.</Text>
          ) : (
            <>
              <Text style={styles.meta}>No recording yet.</Text>
              {/* WHERE THE BUTTONS ARE, so the files appear under the thumb
                  that chose them. The state is this section's, so the panel
                  moves into the card below, unbroken, once the first file has
                  created the recording. */}
              <UploadPanel uploads={uploads} recording={recording} />
              <Row>
                <Button
                  testID="recording-upload"
                  label="Upload files…"
                  disabled={choosing}
                  onPress={() => void uploads.pick()}
                />
                <Button
                  testID="recording-import-zoom"
                  label="Import from Zoom"
                  variant="secondary"
                  disabled={choosing}
                  onPress={() => onImportZoom(session)}
                />
              </Row>
              {/*
                THE WAY OUT OF A CARD THAT OTHERWISE NEVER LEAVES.

                A class that met and was never recorded keeps a "no recording
                yet" row on the work queue for the life of the course — the row
                has no expiry, unlike the publish reminder. Deleting the session
                would clear it but destroy that day's register with it. This
                clears the recording row without destroying anything, and it is
                reversible above. The class still owes its attendance.
              */}
              <Button
                testID="session-not-recorded"
                label="This class was not recorded"
                variant="quiet"
                hug
                disabled={choosing}
                busy={busy === 'notRecorded'}
                onPress={() =>
                  run('notRecorded', () =>
                    updateSession({ sessionId: session.id, notRecorded: true }),
                  )
                }
              />
            </>
          )
        ) : (
          <RecordingCard
            recording={recording}
            session={session}
            cls={cls}
            mayEdit={mayEdit}
            isAdmin={isAdmin}
            busy={busy}
            uploading={uploading}
            choosing={choosing}
            onUpload={() => void uploads.pick()}
            uploadPanel={<UploadPanel uploads={uploads} recording={recording} />}
            onRun={run}
            onOpenLedger={onOpenLedger}
            onPlay={onPlay}
            onImportZoom={onImportZoom}
          />
        )}
      </Card>
    </>
  );
}

function RecordingCard({
  recording: r,
  session,
  cls,
  mayEdit,
  isAdmin,
  busy,
  uploading,
  choosing,
  onUpload,
  uploadPanel,
  onRun,
  onOpenLedger,
  onPlay,
  onImportZoom,
}: {
  recording: RecordingRow;
  session: SessionRow;
  cls: CourseRow;
  mayEdit: boolean;
  isAdmin: boolean;
  busy: string | null;
  uploading: boolean;
  /** Files are being chosen or sent: the upload panel is the card's task. */
  choosing: boolean;
  onUpload: () => void;
  /** The files being chosen or sent, drawn beside the button that chose them. */
  uploadPanel: ReactNode;
  onRun: (key: string, fn: () => Promise<unknown>) => void;
  onOpenLedger: (recording: RecordingRow) => void;
  onPlay: (recording: RecordingRow, session: SessionRow, itemId?: string) => void;
  onImportZoom: (session: SessionRow) => void;
}) {
  const blockers = publishBlockers(r);
  /*
   * THE SESSION'S DEADLINE IS A PUBLISH BLOCKER TOO, and it was the one the
   * screen did not know about.
   *
   * `allowedTransitions` describes the recording's own lifecycle; the server
   * additionally refuses to publish onto a session whose listen-by date has gone
   * ("Move it before publishing, or the students you excused will not be able to open it"). So an
   * end-of-term ARCHIVED recording — the case the manual calls reversible with
   * "one tap puts it back" — drew a Publish button that could only ever return
   * an error. This app's rule is that a control which cannot succeed is not
   * offered; the card says why instead, and the way back is real: move the
   * session's Listen by date forward first.
   */
  const deadlinePassed = isOverdue(session.dueDate, todayInZone(INSTITUTE_TIMEZONE));
  // None for staff who may not change it: no Publish, no ⋮, no notes on why
  // publishing waits.
  const moves = mayEdit ? allowedTransitions(r.status).filter((to) => to !== 'needsAttention') : [];
  const items = Object.values(r.media);
  const playable = startingItem(r.media, r.defaultVersion);
  const arriving = items.some((i) => i.status === 'uploading' || i.status === 'copying');
  const failedZoom = items.some((i) => i.status === 'failed' && i.zoom);
  /*
   * WHO MAY REMOVE A FILE, as the server decides it: from a draft never
   * published, whoever manages the class; from one that has ever been
   * published, an admin, for storage, whatever its status now; from a live
   * one, nobody — it is hidden instead, so nothing a student is part-way
   * through vanishes. (The server also asks the listening history.)
   */
  const canRemoveReady = r.status !== 'published' && (isAdmin || !hasLedger(r));
  // A file students never saw — still arriving, or failed — can go in any
  // state: that is cancelling an upload or clearing a failed import.
  const canRemove = (item: MediaItem) => mayEdit && (item.status !== 'ready' || canRemoveReady);
  // Removing a file DELETES it from the media bucket — it is gone, and a Zoom
  // import has to be re-imported while an upload needs the original again.
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const removing = confirmRemove ? r.media[confirmRemove] : undefined;
  // Close the confirm if what it confirms stops being possible underneath it —
  // the same guard ConfirmDanger applies, so the open panel can never outlive
  // its precondition and offer a button that could only fail.
  useEffect(() => {
    if (confirmRemove && (!removing || (removing.status === 'ready' && !canRemoveReady))) setConfirmRemove(null);
  }, [confirmRemove, removing, canRemoveReady]);
  // No media is a NORMAL state here, not a failure: mid-upload, after a failed
  // one, or after a removal. Only say something is wrong once nothing is in
  // flight — otherwise a healthy upload reads as broken for its whole duration.
  const needsMedia = !playable && !arriving && !uploading;
  // Discarding a recording that never held anything destroys nothing, so it is
  // not the admin-only permanent delete. NOT `isEmptyDraft`, which is only
  // "needs media": a recording walked back from published has that same shape
  // with its whole ledger intact, and the server refuses a manager there — so
  // this used to offer a manager a button that could only fail, and an admin the
  // words "nothing is lost" over a term of listening history.
  const canDiscard = isDiscardable(r);
  const totalBytes = items.reduce((n, i) => n + (i.sizeBytes ?? 0), 0);
  // Never for a live recording — the server refuses it too (unpublish or
  // archive first), so offering it would only produce an error.
  const canDelete = mayEdit && r.status !== 'published' && (isAdmin || canDiscard);
  // The moves that take it out of students' hands, or back to work on: the
  // ⋮'s. Publish stays a button, the one move that is the point of the card.
  const otherMoves = moves.filter((to) => to !== 'published');
  const [adding, setAdding] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  /*
   * ARCHIVE AND UNPUBLISH ASK FIRST WHILE SOMEONE CAN PLAY IT (owner,
   * 2026-11-11): either closes it at once, to the excused and to the students
   * it was given to, mid-sentence if they are listening. With nobody able to
   * play it the move runs as it always has. The count is live while the
   * confirm is open; until the reads behind it answer, it asks anyway.
   */
  const [closing, setClosing] = useState<RecordingStatus | null>(null);
  const who = useWhoLosesIt(session, { value: r, resolved: true }, cls, todayInZone(INSTITUTE_TIMEZONE));
  const losing = who === 'unchecked' ? who : who ? who.closes().length : null;
  const closingWarning = closing
    ? `${LABELS[closing]} ${r.title}? ${
        losing === null
          ? 'Checking who can play it…'
          : losing === 'unchecked'
            ? 'Who can play it right now could not be checked.'
            : losing === 0
            ? 'Nobody can play it right now.'
            : `It closes now for ${losing} student${losing === 1 ? '' : 's'} who can play it.`
      }${deadlinePassed ? ' To publish it again, first move its listen-by date forward, which reopens it to the students you excused.' : ''}`
    : '';
  const move = (to: RecordingStatus) => {
    const closes = r.status === 'published' && (to === 'archived' || to === 'unpublished');
    if (closes && (losing === null || losing === 'unchecked' || losing > 0)) {
      setClosing(to);
      return;
    }
    onRun(`status-${r.id}`, () => setRecordingStatus({ recordingId: r.id, status: to }));
  };
  const fromMenu = (fn: () => void) => {
    setMenuOpen(false);
    fn();
  };
  // Closed first and chosen in the same tap: the browser opens its file
  // chooser only from inside the gesture that asked for it.
  const fromMenuAdd = (fn: () => void) => {
    setAdding(false);
    fn();
  };

  // Takes over the card for the same reason ConfirmDanger does: a confirmation
  // that leaves Publish and Delete tappable underneath it is not a confirmation.
  if (removing && canRemove(removing)) {
    return (
      <Card>
        <Notice tone="error">
          Remove “{itemLabel(removing)}” from “{r.title}”? The file is deleted permanently. A
          Zoom file would have to be imported again; an uploaded one needs the original file. The
          recording and its other files stay.
        </Notice>
        <Row>
          <Button
            testID="recording-remove-confirm"
            label="Remove file"
            variant="danger"
            busy={busy === `remove-${r.id}`}
            onPress={() =>
              onRun(`remove-${r.id}`, async () => {
                await removeRecordingMedia({ recordingId: r.id, itemId: removing.id });
                setConfirmRemove(null);
              })
            }
          />
          <Button
            label="Cancel"
            variant="quiet"
            disabled={busy === `remove-${r.id}`}
            onPress={() => setConfirmRemove(null)}
          />
        </Row>
      </Card>
    );
  }

  return (
    <>
      {/* THE STATE OF IT ON ONE LINE: status, size, the way to who has
          listened, and the ⋮ that holds what takes it away. */}
      <View style={styles.recMeta}>
        <StatusChip status={r.status} />
        <Text style={styles.hint}>
          {/* Silent while uploading — the progress bar below already says it,
              and two live descriptions of one operation just compete. */}
          {uploading
            ? ''
            : items.length > 0
              ? [r.durationSec ? fmtDuration(r.durationSec) : null, totalBytes ? `${(totalBytes / 1024 / 1024).toFixed(1)}\u00a0MB` : null]
                  .filter(Boolean)
                  .join(' · ')
              : 'no files yet'}
        </Text>
        {hasLedger(r) ? (
          <Text testID="recording-ledger" role="link" style={styles.link} onPress={() => onOpenLedger(r)}>
            Progress ›
          </Text>
        ) : null}
        {otherMoves.length > 0 || canDelete ? (
          <View style={styles.recMenu}>
            <IconButton
              testID="recording-actions"
              icon="more-vert"
              bare
              label="More actions for this recording"
              busy={busy === `status-${r.id}`}
              // Off while a delete is being confirmed: a confirmation that
              // leaves Archive and Unpublish operable beside it is not one.
              disabled={uploading || confirmDelete || closing !== null}
              onPress={() => setMenuOpen(true)}
            />
          </View>
        ) : null}
      </View>

      {needsMedia ? (
        <Notice tone="info">
          {!mayEdit
            ? 'Nothing on this recording can be played yet.'
            : failedZoom
            ? 'Nothing on this recording can be played yet. Retry the Zoom import, or remove the failed file and upload the class instead.'
            : 'Nothing on this recording can be played yet. Upload the file, or import it from Zoom.'}
        </Notice>
      ) : null}
      {r.status === 'needsAttention' && r.attentionReason ? (
        <Notice tone="error">{r.attentionReason}</Notice>
      ) : null}
      {/* A PLAYABLE FILE BESIDE A FAILED ONE still needs attention, and there
          is no Publish here to explain it: an upload made beside a failed
          import left the card with no word of what was in the way. */}
      {mayEdit && r.status === 'needsAttention' && playable && blockers.includes('failed') ? (
        <Notice tone="info">Retry or remove the failed file to publish.</Notice>
      ) : null}

      <Sheet visible={menuOpen} title={r.title} onClose={() => setMenuOpen(false)} closeAt="corner">
        {otherMoves.map((to) => (
          <SheetOption
            key={to}
            testID={`recording-${to}`}
            label={LABELS[to]}
            detail={MOVE_DETAIL[to]}
            onPress={() => fromMenu(() => move(to))}
          />
        ))}
        {canDelete ? (
          <SheetOption
            testID="recording-delete"
            label={canDiscard ? 'Discard recording' : 'Delete recording'}
            detail={canDiscard ? 'Clears the empty recording off this session.' : 'Removes every file and every listening record.'}
            tone="danger"
            onPress={() => fromMenu(() => setConfirmDelete(true))}
          />
        ) : null}
      </Sheet>

      <ConfirmDanger
        enabled={canDelete}
        opened={{ open: confirmDelete, close: () => setConfirmDelete(false) }}
        label={canDiscard ? 'Discard recording' : 'Delete recording'}
        confirmLabel={canDiscard ? 'Discard' : 'Delete permanently'}
        warning={
          canDiscard
            ? 'This clears the empty recording off the session so you can start again. Nothing has been uploaded, so nothing is lost.'
            : "This permanently removes every file and every listening record for it — it can't be undone. Archiving keeps everything; delete only to free up storage."
        }
        busy={busy === `del-${r.id}`}
        confirmTestID="recording-delete-confirm"
        onConfirm={() => onRun(`del-${r.id}`, () => deleteRecording({ recordingId: r.id }))}
      >
        <ConfirmDanger
          enabled={r.status === 'published'}
          opened={{ open: closing !== null, close: () => setClosing(null) }}
          label={closing ? LABELS[closing] : 'Archive'}
          confirmLabel={closing ? LABELS[closing] : 'Archive'}
          warning={closingWarning}
          busy={busy === `status-${r.id}`}
          confirmTestID="recording-close-confirm"
          onConfirm={() => {
            const to = closing;
            if (!to) return;
            onRun(`status-${r.id}`, async () => {
              await setRecordingStatus({ recordingId: r.id, status: to });
              setClosing(null);
            });
          }}
        >
        {/* EVERY action on this card belongs inside the confirm, so opening it
            replaces all of them. These sat outside at first and stayed
            tappable underneath "discard this?" — the exact flaw ConfirmDanger
            exists to prevent, and one only a native run in the needs-audio state
            surfaced. */}
        {/* MORE FILES, in any state: each is a new part or another version of
            one, from this device or from Zoom — the second half of a class in
            another meeting is a part too — and students see it once it has
            arrived. */}
        <SectionTitle
          action={
            mayEdit ? (
              <IconButton
                testID="recording-add"
                icon="add"
                label="Add files to this recording"
                disabled={choosing || uploading}
                onPress={() => setAdding(true)}
              />
            ) : undefined
          }
        >
          Files
        </SectionTitle>
        <Sheet visible={adding} title="Add files" onClose={() => setAdding(false)} closeAt="corner">
          <SheetOption
            testID="recording-upload"
            label="Upload files"
            detail="Audio or video from this device."
            onPress={() => fromMenuAdd(() => onUpload())}
          />
          <SheetOption
            testID="recording-import-zoom-more"
            label={items.length > 0 ? 'Add from Zoom' : 'Import from Zoom'}
            detail="A meeting's recording, copied here."
            onPress={() => fromMenuAdd(() => onImportZoom(session))}
          />
        </Sheet>
        <MediaList
          recording={r}
          disabled={uploading || busy !== null}
          canRemove={canRemove}
          onPlay={(itemId) => onPlay(r, session, itemId)}
          onEdit={mayEdit ? (edit) => onRun(`edit-${r.id}`, () => editRecordingMedia({ recordingId: r.id, ...edit })) : null}
          onRemove={setConfirmRemove}
        />
        {uploadPanel}
        {failedZoom && mayEdit ? (
          <Button
            testID="recording-retry-import"
            label="Retry import"
            variant="secondary"
            hug
            busy={busy === `retry-${r.id}`}
            disabled={uploading}
            onPress={() => onRun(`retry-${r.id}`, () => retryZoomImport({ recordingId: r.id }))}
          />
        ) : null}
        {playable || moves.includes('published') ? (
          <Row>
            {/* Publish is the primary when it is on offer; otherwise Play is.
                Never two primaries. */}
            {moves.includes('published') ? (
              <Button
                testID="recording-published"
                label={LABELS.published}
                disabled={uploading || blockers.length > 0 || deadlinePassed}
                busy={busy === `status-${r.id}`}
                onPress={() => onRun(`status-${r.id}`, () => setRecordingStatus({ recordingId: r.id, status: 'published' }))}
              />
            ) : null}
            {playable ? (
              <Button
                testID="recording-play"
                label="Play"
                variant={moves.includes('published') ? 'secondary' : 'primary'}
                disabled={uploading}
                onPress={() => onPlay(r, session)}
              />
            ) : null}
          </Row>
        ) : null}

        {/* SAY WHY THE BUTTON IS OFF, or a greyed Publish reads as a broken app.
            Only when publishing is a move on offer at all — a live recording has
            no Publish to explain. */}
        {moves.includes('published') && deadlinePassed ? (
          <Notice tone="info">
            This session&apos;s due date has passed, so the students you excused could not open it.
            Move the date forward on the session above first.
          </Notice>
        ) : null}
        {moves.includes('published') && blockers.some((b) => b !== 'status') ? (
          <Notice tone="info">
            {blockers.includes('pending')
              ? 'Publishing waits until every file has arrived.'
              : blockers.includes('failed')
                ? 'Retry or remove the failed files before publishing.'
                : 'Add a file students can play before publishing.'}
          </Notice>
        ) : null}
        </ConfirmDanger>
      </ConfirmDanger>
    </>
  );
}

const LABELS: Record<RecordingStatus, string> = {
  draft: 'Back to draft',
  published: 'Publish',
  archived: 'Archive',
  unpublished: 'Unpublish',
  needsAttention: 'Flag a problem',
};

/** What each move in the ⋮ does, under its name. */
const MOVE_DETAIL: Record<RecordingStatus, string> = {
  draft: 'Not visible to students. Fix it, then publish it again.',
  published: 'Opens it to the students you excused. You can then give it to others from Progress.',
  archived: 'Closes it to students and takes it out of the course totals. Publish puts it back.',
  unpublished: 'Closes it to students. It goes back to draft before it is published again.',
  needsAttention: 'Marks it as needing a fix before it can be published.',
};

function fmtDuration(s: number) {
  const h = Math.floor(s / 3600);
  const m = Math.round((s % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

const styles = StyleSheet.create({
  meta: { fontSize: 14, color: t.text.secondary },
  notes: { fontSize: 14, color: t.text.secondary, marginTop: spacing(2) },
  hint: { fontSize: 13, color: t.text.secondary },
  rosterRow: { marginTop: spacing(3) },
  rosterRowWide: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing(4),
    marginTop: 0,
    paddingVertical: spacing(2),
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: t.border.subtle,
  },
  rosterName: { marginBottom: spacing(1) },
  rosterNameWide: { flex: 1, marginBottom: 0 },
  rosterNameText: { fontSize: 15, color: t.text.primary },
  rosterHint: { fontSize: 12, color: t.text.secondary, marginTop: 2 },
  segment: {
    flexDirection: 'row',
    borderRadius: 8,
    borderWidth: 1,
    borderColor: t.border.strong,
    overflow: 'hidden',
    // CAPPED IN THE STACKED LAYOUT TOO, but capped — not shrink-wrapped. Below
    // the 900px breakpoint the name sits above its control, and `segBtn`'s
    // `flex: 1` spread three segments across the whole card: 215px each at a
    // 720px window, twice their width on a desktop. `maxWidth` alone fixes that,
    // because a column child still stretches to the card and stops here.
    // `alignSelf: 'flex-start'` does NOT: it collapses the row to fit its
    // content, and with a zero flex-basis that content is one label's width, so
    // all three came out 49px and "Excused" was sliced mid-letter at 320, 390
    // and 720 alike.
    maxWidth: 330,
  },
  // Fixed rather than capped, so every row's three states line up in a column
  // the eye can run down whatever the names beside them measure.
  segmentWide: { width: 330 },
  /*
   * ONE COLUMN FOR THE WHOLE SCREEN — and `Screen` now carries it, so the
   * heading ends where the cards do.
   *
   * A REGISTER is read one line at a time: at the list width it put every name
   * and its control 470px apart. Capping the ROWS instead left a 339px strip of
   * empty card to the right of each; capping the CARDS left the H1 running 200px
   * past them. `width="read"` caps the page, and every card in it simply fills.
   */
  // 44pt: this is the single most-tapped control in the staff app — once per
  // student, per session — and it was 32px tall at phone width.
  segBtn: {
    flex: 1,
    paddingVertical: spacing(2),
    minHeight: 44,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: t.bg.surface,
  },
  segBtnOn: { backgroundColor: t.accent.base },
  segText: { fontSize: 13, fontWeight: '600', color: t.text.secondary },
  segTextOn: { color: t.accent.onAccent },
  recMeta: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', columnGap: spacing(3), marginBottom: spacing(2) },
  // Pinned to the end of the line, however much of it the words take.
  recMenu: { marginLeft: 'auto' },
  link: { fontSize: 13, color: t.text.accent, textDecorationLine: 'underline' },
  progressWrap: { marginTop: spacing(3), backgroundColor: t.bg.inset, borderRadius: 6, overflow: 'hidden', minHeight: 26, justifyContent: 'center' },
  progressBar: { position: 'absolute', left: 0, top: 0, bottom: 0, backgroundColor: t.bg.sage },
  progressText: { fontSize: 12, color: t.text.primary, paddingHorizontal: spacing(2), paddingVertical: spacing(1) },
});
