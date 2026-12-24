/**
 * The LMS's documents as an assistant is told them: names instead of ids,
 * dates in institute time, and every state worked out by the functions the
 * screens and the workbooks use, so an answer here is the answer there.
 *
 * Nothing here reads the database; `mcpTools.ts` fetches and asks.
 */
import {
  INSTITUTE_TIMEZONE,
  canPlayFromCourse,
  closesOn,
  courseStudentStats,
  daysUntilDue,
  gradeText,
  hasOwnDates,
  isOverdue,
  itemLabel,
  joinedOn,
  leftOn,
  listenedShare,
  registerExpects,
  staffLinks,
  stampInZone,
  submissionId,
  tallyCounts,
  workTally,
  type AttachmentMap,
  type CourseData,
  type CourseDoc,
  type CourseworkCounts,
  type RecordingDoc,
  type StaffWorkState,
  type StudentCourseStats,
  type WorkTally,
  type WorkbookContext,
  type WorkbookCoursework,
  type WorkbookSession,
} from '@sabeel/shared';
import type { Row } from './mcpRecords';

/** A question that cannot be answered as asked, in words the assistant can act on. Never reported as a fault. */
export class Refusal extends Error {}

/** A moment on the institute's clock, "2026-12-24 18:05"; nothing for a moment that never came. */
export const at = (ms: number | null | undefined) => (typeof ms === 'number' ? stampInZone(INSTITUTE_TIMEZONE, ms) : undefined);
const percent = (share: number | null | undefined) => (typeof share === 'number' ? `${Math.round(share * 100)}%` : undefined);
const megabytes = (bytes: number) => Math.round(bytes / 1e5) / 10;
const minutes = (seconds: number | null) => (seconds === null ? undefined : Math.round(seconds / 60));
const byDate = (a: { date: string }, b: { date: string }) => a.date.localeCompare(b.date);

export const runningState = (c: CourseDoc) =>
  c.effectiveActive ? 'running' : c.archivedAccess ? 'archived, recordings still open to its students' : 'archived';

/** Which class an answer is about. */
export const courseRef = (d: Pick<CourseData, 'course' | 'cohortName'>) => ({ course: d.course.name, cohort: d.cohortName, course_id: d.course.id });

/** Attached files, in the order they were added, by the ids `get_files` takes. */
export const fileList = (files: AttachmentMap) =>
  Object.values(files)
    .sort((a, b) => a.addedAt - b.addedAt)
    .map((f) => ({ file_id: f.id, name: f.name, type: f.contentType, mb: megabytes(f.sizeBytes) }));

// --------------------------------------------------------------- recordings

const RECORDING_STATUS: Record<RecordingDoc['status'], string> = {
  draft: 'draft: not published, students cannot see it',
  published: 'published',
  archived: 'archived: closed to students',
  unpublished: 'unpublished: taken back from students',
  needsAttention: 'needs attention: an import failed, not published',
};

const FILE_STATUS = { uploading: 'uploading', copying: 'copying from Zoom', ready: 'ready', failed: 'failed' } as const;

/** Where a recording came from: a teacher's own files, Zoom, or some of each. */
export function cameFrom(r: RecordingDoc): 'upload' | 'Zoom' | 'upload and Zoom' {
  const from = new Set(Object.values(r.media).map((m) => m.source));
  if (from.size === 2) return 'upload and Zoom';
  return (from.size ? from.has('zoom') : r.source === 'zoom') ? 'Zoom' : 'upload';
}

export function recordingAnswer(r: RecordingDoc & { id: string }, ctx: WorkbookContext) {
  return {
    recording_id: r.id,
    status: RECORDING_STATUS[r.status],
    problem: r.attentionReason,
    came_from: cameFrom(r),
    minutes: minutes(r.durationSec),
    mb: megabytes(Object.values(r.media).reduce((sum, m) => sum + (m.sizeBytes ?? 0), 0)),
    published: at(r.publishedAt),
    files: Object.values(r.media)
      .sort((a, b) => a.part - b.part)
      .map((m) => ({
        file_id: m.id,
        part: m.part,
        what: itemLabel(m),
        kind: m.kind,
        from: m.source,
        zoom_topic: m.zoom?.topic,
        zoom_started: m.zoom?.segmentStart ? at(Date.parse(m.zoom.segmentStart)) : undefined,
        added: at(m.addedAt),
        added_by: ctx.names.get(m.addedBy),
        minutes: minutes(m.durationSec),
        mb: m.sizeBytes === null ? undefined : megabytes(m.sizeBytes),
        status: FILE_STATUS[m.status],
        problem: m.failReason,
        hidden_from_students: m.hidden || undefined,
      })),
  };
}

/** Whether a session has its recording, in the words of why not. */
export function recordingState(s: WorkbookSession, recording: (RecordingDoc & { id: string }) | undefined, today: string) {
  if (recording) return RECORDING_STATUS[recording.status];
  if (s.notRecorded) return 'none needed: marked not recorded';
  return s.date <= today ? 'missing' : 'not met yet';
}

/** One recording given to one student: optional, until a date. */
export function givenAnswer(g: Row<'givenRecordings'>, d: CourseData, ctx: WorkbookContext) {
  const recording = d.recordings.find((r) => r.id === g.recordingId);
  const enrolled = d.enrollments.find((e) => e.studentUid === g.studentUid)?.active === true;
  const heard = d.progress.find((p) => p.studentUid === g.studentUid && p.recordingId === g.recordingId);
  const days = daysUntilDue(g.openUntil, ctx.today);
  const state = isOverdue(g.openUntil, ctx.today)
    ? 'ended'
    : !enrolled
      ? 'closed: the student has left the course'
      : recording?.status !== 'published'
        ? 'closed: the recording is not published'
        : !canPlayFromCourse(d.course)
          ? 'closed: the course is archived'
          : 'open';
  return {
    student: ctx.names.get(g.studentUid),
    student_id: g.studentUid,
    session: recording?.title,
    date: recording?.date,
    recording_id: g.recordingId,
    open_until: g.openUntil,
    state,
    days_left: state === 'open' ? days : undefined,
    given_by: ctx.names.get(g.givenBy),
    given: at(g.givenAt),
    listened: heard ? percent(listenedShare(heard.listenedMs, recording?.durationSec ?? null)) : '0%',
    last_listened: at(heard?.updatedAt),
  };
}

// ----------------------------------------------------------------- sessions

/** Every student a class has something about: its enrolments and its registers. */
function studentsOf(d: CourseData): string[] {
  return [...new Set([...d.enrollments.map((e) => e.studentUid), ...d.sessions.flatMap((s) => Object.keys(s.attendance))])];
}

export type StatsOf = ReadonlyMap<string, StudentCourseStats>;
export const statsOf = (d: CourseData, ctx: WorkbookContext, uids = studentsOf(d)): StatsOf =>
  new Map(uids.map((uid) => [uid, courseStudentStats(d, uid, ctx)]));

const OUTCOME = { completed: 'completed', open: 'still to do', missed: 'missed the deadline', closed: 'closed before they could' } as const;

/** One required listening: what became of it, and the evidence. */
function listeningAnswer(item: StudentCourseStats['items'][number]) {
  return {
    outcome: OUTCOME[item.outcome],
    listened: percent(item.heard),
    last_listened: at(item.lastListened),
    completed: at(item.completedAt),
    marked_by: item.markedBy === 'student' ? undefined : item.markedBy,
    staff_reason: item.override?.reason,
  };
}

function sessionHead(d: CourseData, s: WorkbookSession, ctx: WorkbookContext) {
  const recording = d.recordings.find((r) => r.id === s.recordingId);
  return {
    session_id: s.id,
    date: s.date,
    title: s.title,
    url: staffLinks.session(s.courseId, s.id),
    listen_by: s.dueDate,
    recording: recordingState(s, recording, ctx.today),
  };
}
const registerState = (s: WorkbookSession, today: string) =>
  s.attendanceSubmittedAt !== null ? 'taken' : s.date <= today ? 'NOT TAKEN' : 'not met yet';

/** A session in a list: counts, not names. */
export function sessionLine(d: CourseData, s: WorkbookSession, stats: StatsOf, ctx: WorkbookContext) {
  const marks = Object.values(s.attendance);
  const taken = s.attendanceSubmittedAt !== null;
  const items = [...stats.values()].flatMap((st) => st.items.filter((i) => i.session.id === s.id));
  const count = (o: string) => items.filter((i) => i.outcome === o).length;
  return {
    ...sessionHead(d, s, ctx),
    attendance: taken
      ? { present: marks.filter((m) => m === 'present').length, absent: marks.filter((m) => m === 'absent').length, excused: marks.filter((m) => m === 'excused').length }
      : registerState(s, ctx.today),
    listening: items.length ? { required: items.length, completed: count('completed'), to_do: count('open'), missed: count('missed') } : undefined,
  };
}

/** A session with its whole register by name, its recording's files, and what each excused student did. */
export function sessionAnswer(d: CourseData, s: WorkbookSession, stats: StatsOf, given: Row<'givenRecordings'>[], ctx: WorkbookContext) {
  const recording = d.recordings.find((r) => r.id === s.recordingId);
  const name = (uid: string) => ctx.names.get(uid) ?? 'someone no longer in the app';
  const taken = s.attendanceSubmittedAt !== null;
  const marked = (status: string) =>
    Object.entries(s.attendance)
      .filter(([, m]) => m === status)
      .map(([uid]) => name(uid))
      .sort();
  return {
    ...courseRef(d),
    ...sessionHead(d, s, ctx),
    notes: s.notes,
    attendance: taken
      ? {
          present: marked('present'),
          absent: marked('absent'),
          excused: marked('excused'),
          not_marked: d.enrollments
            .filter((e) => !s.attendance[e.studentUid] && registerExpects(e, s, INSTITUTE_TIMEZONE))
            .map((e) => name(e.studentUid)),
          taken: at(s.attendanceSubmittedAt),
          taken_by: s.attendanceSubmittedBy ? name(s.attendanceSubmittedBy) : undefined,
        }
      : registerState(s, ctx.today),
    recording_files: recording ? recordingAnswer(recording, ctx) : undefined,
    required_listening: [...stats.values()].flatMap((st) =>
      st.items.filter((i) => i.session.id === s.id).map((i) => ({ student: name(i.studentUid), student_id: i.studentUid, ...listeningAnswer(i) })),
    ),
    given_to: given
      .filter((g) => g.recordingId === s.recordingId)
      .map((g) => ({ ...givenAnswer(g, d, ctx), session: undefined, date: undefined, recording_id: undefined })),
  };
}

// -------------------------------------------------------------- assignments

/** Where one student's work stands, for a list of who owes what: `workTally`'s own answer. */
export function owes(
  cw: WorkbookCoursework,
  sub: CourseData['submissions'][number],
  grade: CourseData['grades'][number] | undefined,
  today: string,
): 'can still hand in' | 'missed' | 'no' | null {
  const tally = workTally(cw.grading, sub, grade, today, true, INSTITUTE_TIMEZONE);
  if (!tally || tally.state === 'notRequired') return null;
  if (tally.state === 'toDo' || tally.state === 'pastDue') return 'can still hand in';
  return tally.state === 'missed' ? 'missed' : 'no';
}

export const WORK_STATES = ['to_do', 'past_due', 'missed', 'to_grade', 'graded_not_returned', 'returned', 'not_required', 'closed'] as const;
export type WorkStateName = (typeof WORK_STATES)[number];
const STATE_NAME: Record<StaffWorkState, WorkStateName> = {
  toDo: 'to_do',
  pastDue: 'past_due',
  missed: 'missed',
  toGrade: 'to_grade',
  graded: 'graded_not_returned',
  returned: 'returned',
  notRequired: 'not_required',
  closed: 'closed',
};

export interface Work {
  cw: WorkbookCoursework;
  sub: CourseData['submissions'][number];
  grade: CourseData['grades'][number] | undefined;
  tally: WorkTally;
  state: WorkStateName;
}

/** Every piece of work that counts on a class's posted assignments (`workTally`). */
export function workOf(d: CourseData, ctx: WorkbookContext): Work[] {
  const posted = new Map(d.coursework.filter((cw) => cw.status === 'posted').map((cw) => [cw.id, cw]));
  const grades = new Map(d.grades.map((g) => [submissionId(g.studentUid, g.courseworkId), g]));
  return d.submissions.flatMap((sub) => {
    const cw = posted.get(sub.courseworkId);
    if (!cw) return [];
    const grade = grades.get(submissionId(sub.studentUid, sub.courseworkId));
    const tally = workTally(cw.grading, sub, grade, ctx.today, d.course.effectiveActive, INSTITUTE_TIMEZONE);
    return tally ? [{ cw, sub, grade, tally, state: STATE_NAME[tally.state] }] : [];
  });
}

const countsAnswer = (c: CourseworkCounts) => ({
  students: c.expected,
  handed_in: c.handedIn,
  late: c.late,
  to_grade: c.toGrade,
  graded_not_returned: c.toReturn,
  returned: c.returned,
  to_do: c.notInYet,
  past_due: c.pastDue,
  missed: c.missed,
  closed: c.closed,
  not_required: c.notRequired,
  average_grade: percent(c.average),
});

export function assignmentLine(d: CourseData, cw: WorkbookCoursework, work: Work[], ctx: WorkbookContext) {
  const open = cw.status === 'posted' && cw.closedAt === null && d.course.effectiveActive;
  return {
    assignment_id: cw.id,
    title: cw.title,
    url: staffLinks.assignment(cw.courseId, cw.id),
    status: cw.status === 'draft' ? 'draft: students cannot see it' : open ? 'posted' : 'posted, no longer taking work',
    due: cw.dueDate,
    late_work_until: cw.lateUntil ?? 'no late work',
    days_until_due: open ? daysUntilDue(cw.dueDate, ctx.today) : undefined,
    graded: cw.grading.kind === 'points' ? `out of ${cw.grading.outOf}` : 'Satisfactory / Needs work',
    counts: cw.status === 'posted' ? countsAnswer(tallyCounts(work.filter((w) => w.cw.id === cw.id).map((w) => w.tally))) : undefined,
  };
}

/** An assignment in full: its instructions and files. */
export const assignmentAnswer = (d: CourseData, cw: WorkbookCoursework, work: Work[], ctx: WorkbookContext) => ({
  ...courseRef(d),
  ...assignmentLine(d, cw, work, ctx),
  posted: at(cw.postedAt),
  posted_by: cw.postedBy ? ctx.names.get(cw.postedBy) : undefined,
  edited: at(cw.editedAt),
  instructions: cw.instructions,
  files: fileList(cw.files),
});

/** One student's work: where it stands, the grade and comments, and, asked for, what they wrote. */
export function workAnswer(w: Work, ctx: WorkbookContext, answers: boolean) {
  const { sub, cw, grade } = w;
  // A second try waiting to be graded still carries the first one's return,
  // which is not its grade: the first is under `earlier_attempts`.
  const returned = w.state === 'returned' ? sub.returned : null;
  // Saved and not given back yet: the teachers' own, which the student does not see.
  const saved = grade && w.state !== 'returned' && (grade.grade || grade.feedback) ? grade : undefined;
  return {
    state: w.state,
    late: w.tally.late || undefined,
    handed_in: at(sub.handedInAt),
    attempt: sub.attempt > 1 ? sub.attempt : undefined,
    own_due_date: hasOwnDates(sub) ? sub.dueDate : undefined,
    can_hand_in_until: w.state === 'to_do' || w.state === 'past_due' ? closesOn(sub) : undefined,
    more_time: sub.moreTime ? { reason: sub.moreTime.reason, by: ctx.names.get(sub.moreTime.by) } : undefined,
    not_required_because: sub.notRequired?.reason,
    grade: returned?.grade ? gradeText(returned.grade, cw.grading) : undefined,
    comments: returned?.feedback,
    returned: at(returned?.at),
    asked_for_another_try: (sub.state === 'open' && sub.returned?.retry) || undefined,
    saved_not_returned: saved
      ? { grade: saved.grade ? gradeText(saved.grade, cw.grading) : undefined, comments: saved.feedback, by: ctx.names.get(saved.gradedBy) }
      : undefined,
    answer: answers ? sub.note : undefined,
    files: fileList(sub.files),
    earlier_attempts: sub.attempts.map((a) => ({
      attempt: a.attempt,
      handed_in: at(a.handedInAt),
      grade: a.returned.grade ? gradeText(a.returned.grade, cw.grading) : undefined,
      comments: a.returned.feedback,
      answer: answers ? a.note : undefined,
      files: fileList(a.files),
    })),
  };
}

// ----------------------------------------------------------------- students

const listeningCounts = (st: StudentCourseStats) => ({
  required: st.required,
  completed: st.completed,
  to_do: st.open,
  missed: st.missed,
  closed: st.closed || undefined,
});
const attendanceCounts = (st: StudentCourseStats) => ({
  held: st.held,
  present: st.present,
  absent: st.absent,
  excused: st.excused,
  rate: st.held ? percent(st.present / st.held) : undefined,
});

/** A class's students, past ones included, with where each stands. */
export function rosterAnswer(stats: StatsOf, work: Work[], students: ReadonlyMap<string, Row<'students'>>, ctx: WorkbookContext) {
  return [...stats.values()]
    .map((st) => {
      const person = students.get(st.studentUid);
      const mine = work.filter((w) => w.sub.studentUid === st.studentUid);
      const counts = tallyCounts(mine.map((w) => w.tally));
      return {
        student: ctx.names.get(st.studentUid) ?? 'someone no longer in the app',
        student_id: st.studentUid,
        email: person?.email,
        in_course: st.enrolled || undefined,
        left: st.left,
        joined: st.joined,
        attendance: attendanceCounts(st),
        listening: listeningCounts(st),
        assignments: mine.length
          ? { handed_in: counts.handedIn, to_do: counts.notInYet, past_due: counts.pastDue, missed: counts.missed, closed: counts.closed, average_grade: percent(counts.average) }
          : undefined,
      };
    })
    .sort((a, b) => Number(!!b.in_course) - Number(!!a.in_course) || a.student.localeCompare(b.student));
}

const MARKS: Record<string, string> = { P: 'present', A: 'absent', E: 'excused', '·': 'register not taken', '': 'not marked' };

/** One student in one class, session by session and assignment by assignment. */
export function studentCourseAnswer(d: CourseData, uid: string, given: Row<'givenRecordings'>[], ctx: WorkbookContext) {
  const st = courseStudentStats(d, uid, ctx);
  const enrolment = d.enrollments.find((e) => e.studentUid === uid);
  return {
    ...courseRef(d),
    state: runningState(d.course),
    in_course: st.enrolled,
    joined: joinedOn(enrolment, INSTITUTE_TIMEZONE),
    left: leftOn(enrolment, INSTITUTE_TIMEZONE),
    away: st.away.length ? st.away : undefined,
    attendance: attendanceCounts(st),
    listening: listeningCounts(st),
    sessions: [...d.sessions]
      .sort(byDate)
      .filter((s) => st.marks.get(s.id) !== '—')
      .map((s) => {
        const item = st.items.find((i) => i.session.id === s.id);
        return {
          date: s.date,
          title: s.title,
          mark: s.date > ctx.today && s.attendanceSubmittedAt === null ? 'not met yet' : MARKS[st.marks.get(s.id) ?? ''],
          listening: item ? { listen_by: s.dueDate, ...listeningAnswer(item) } : undefined,
        };
      }),
    given_recordings: given.map((g) => ({ ...givenAnswer(g, d, ctx), student: undefined, student_id: undefined })),
    assignments: workOf(d, ctx)
      .sort((a, b) => a.cw.dueDate.localeCompare(b.cw.dueDate))
      .map((w) => ({ assignment_id: w.cw.id, title: w.cw.title, due: w.sub.dueDate, ...workAnswer(w, ctx, false) })),
  };
}
