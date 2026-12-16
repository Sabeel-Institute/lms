import { collection, doc, getDocFromServer, query, setDoc, updateDoc, where } from 'firebase/firestore';
import { httpsCallable } from 'firebase/functions';
import {
  COLLECTIONS,
  submissionId,
  type AttachmentFile,
  type CourseworkDoc,
  type CourseworkGrading,
  type CourseworkTallyDoc,
  type DraftDoc,
  type Grade,
  type GradeDoc,
  type SubmissionDoc,
  type SubmissionEventDoc,
} from '@sabeel/shared';
import { db, functions } from './firebase';
import { useLiveDocState, useLiveQuery } from './liveQuery';
import { read, readIfExists } from './documents';

/**
 * Assignments, from the app's side (docs/plans/ASSIGNMENTS.md). The records
 * are `coursework` (the assignment) and `submissions` (one student's work on
 * it); only the screens say "assignment".
 */

export interface SubmissionRow extends SubmissionDoc {
  id: string;
}

export interface CourseworkRow extends CourseworkDoc {
  id: string;
}

const call = <I, O>(name: string) => (input: I) =>
  httpsCallable<I, O>(functions, name)(input).then((r) => r.data);

/**
 * The student's work on every assignment they have, in courses they are still
 * in. `null` until the first snapshot: "nothing to do" is an answer, and a
 * stand-in for "not arrived yet" must not give it.
 */
export function useMySubmissions(uid: string | null): SubmissionRow[] | null {
  return useLiveQuery<SubmissionRow[] | null>(
    () =>
      uid
        ? query(collection(db, COLLECTIONS.submissions), where('studentUid', '==', uid), where('active', '==', true))
        : null,
    [uid],
    {
      label: 'mySubmissions',
      map: (snap) => snap.docs.map((d) => ({ id: d.id, ...read('submissions', d) })),
      empty: null,
    },
  );
}

/** Which assignments the student has an unsent draft on, for "draft saved". */
export function useMyDraftIds(uid: string | null): Set<string> {
  return useLiveQuery<Set<string>>(
    () => (uid ? query(collection(db, COLLECTIONS.drafts), where('studentUid', '==', uid)) : null),
    [uid],
    {
      label: 'myDrafts',
      map: (snap) => new Set(snap.docs.map((d) => read('drafts', d).courseworkId)),
      empty: new Set(),
    },
  );
}

/**
 * One assignment, live. A refusal is an answer: one deleted, not posted, or in
 * a class the reader does not have is withheld by the rules, and its page says
 * it is not available.
 */
export function useCourseworkState(id: string | null) {
  return useLiveDocState<CourseworkRow | null>(
    () => (id ? doc(db, COLLECTIONS.coursework, id) : null),
    [id],
    {
      label: 'coursework',
      map: (snap) => ({ id: snap.id, ...read('coursework', snap) }),
      empty: null,
      denialIsAnswer: true,
    },
  );
}

/** One student's work on one assignment, live — the grade arrives here when returned. */
export function useSubmissionState(studentUid: string | null, courseworkId: string) {
  return useLiveDocState<SubmissionRow | null>(
    () => (studentUid ? doc(db, COLLECTIONS.submissions, submissionId(studentUid, courseworkId)) : null),
    [studentUid, courseworkId],
    {
      label: 'submission',
      map: (snap) => ({ id: snap.id, ...read('submissions', snap) }),
      empty: null,
    },
  );
}

/**
 * The student's own unsent work, live. With `resolved`, because the answer
 * box seeds its editor once and must not seed it from "not arrived yet".
 */
export function useMyDraftState(uid: string | null, courseworkId: string) {
  return useLiveDocState<DraftDoc | null>(
    () => (uid ? doc(db, COLLECTIONS.drafts, submissionId(uid, courseworkId)) : null),
    [uid, courseworkId],
    { label: 'myDraft', map: (snap) => read('drafts', snap), empty: null },
  );
}

/**
 * Save the answer on the student's draft — the one thing they write directly.
 * Markdown, from the formatting editor; the field is still called `note`.
 *
 * An update when the draft exists (a file may have created it), a create
 * otherwise; the rules hold the create to an empty file list. Whether it
 * exists comes from the screen's live draft, NOT a read here: a read needs the
 * network, so offline it failed and took the typed answer with it, where a
 * write is queued by the SDK and goes when the connection does. If the live
 * draft is a moment behind, the write is refused and the autosave keeps the
 * answer to try again.
 *
 * An update names the stored answer it was typed over (`basedOn`), and the
 * rules refuse one typed over an answer that has changed since.
 */
export async function saveDraftNote(
  uid: string,
  courseworkId: string,
  courseId: string,
  note: string,
  /** The stored draft's `updatedAt` this was typed over; null when there is no draft yet. */
  typedOver: number | null,
  at: number,
): Promise<void> {
  const ref = doc(db, COLLECTIONS.drafts, submissionId(uid, courseworkId));
  if (typedOver !== null) {
    await updateDoc(ref, { note, updatedAt: at, basedOn: typedOver });
    return;
  }
  const draft: DraftDoc = { studentUid: uid, courseworkId, courseId, note, files: {}, updatedAt: at };
  await setDoc(ref, draft);
}

/** The stored draft as the server has it now, or null: to tell a changed answer from a refused save. */
export async function storedDraft(uid: string, courseworkId: string): Promise<DraftDoc | null> {
  return readIfExists('drafts', await getDocFromServer(doc(db, COLLECTIONS.drafts, submissionId(uid, courseworkId)))) ?? null;
}

export const handIn = call<{ courseworkId: string }, { handedInAt: number; late: boolean }>('handIn');
export const takeBack = call<{ courseworkId: string }, { takenBackAt: number }>('takeBack');

/** What a file is on: an assignment (or a student's work on it), or a handout. */
type FileItem = { courseworkId: string } | { handoutId: string };

export const startAttachmentUpload = call<
  FileItem & { target: 'coursework' | 'work' | 'handout'; courseId?: string; name: string; sizeBytes: number },
  { fileId: string; url: string; headers: Record<string, string>; expiresAt: number }
>('startAttachmentUpload');
export const cancelAttachmentUpload = call<{ fileId: string }, { cancelled: boolean }>('cancelAttachmentUpload');
export const finalizeAttachment = call<FileItem & { fileId: string }, { file: AttachmentFile }>(
  'finalizeAttachment',
);
/** `held` is a form giving back a file it never saved: refused if it was saved after all. */
export const removeAttachment = call<FileItem & { fileId: string; held?: true }, unknown>('removeAttachment');
export const getAttachmentUrl = call<
  FileItem & { fileId: string; studentUid?: string },
  { url: string; expiresAt: number; name: string; contentType: string }
>('getAttachmentUrl');

// ------------------------------------------------------------ staff side --

export interface GradeRow extends GradeDoc {
  id: string;
}

/** A course's assignments, drafts included. Class-scoped, as the staff rule requires. */
export function useCourseCourseworkState(courseId: string | null): CourseworkRow[] | null {
  return useLiveQuery<CourseworkRow[] | null>(
    () => (courseId ? query(collection(db, COLLECTIONS.coursework), where('courseId', '==', courseId)) : null),
    [courseId],
    {
      label: 'courseCoursework',
      map: (snap) => snap.docs.map((d) => ({ id: d.id, ...read('coursework', d) })),
      empty: null,
    },
  );
}

/**
 * Each assignment's figures in a course, as the server keeps them
 * (`courseworkTallies`): one small document per assignment. The course's page
 * and its Assignments list read these; reading every piece of work and every
 * grade in the course for four numbers a card was two seconds on a phone.
 */
export function useCourseTalliesState(courseId: string): Map<string, CourseworkTallyDoc> | null {
  return useLiveQuery<Map<string, CourseworkTallyDoc> | null>(
    () => query(collection(db, COLLECTIONS.courseworkTallies), where('courseId', '==', courseId)),
    [courseId],
    {
      label: 'courseTallies',
      map: (snap) => new Map(snap.docs.map((d) => [d.id, read('courseworkTallies', d)])),
      empty: null,
    },
  );
}

/**
 * One assignment's work, across its class: the grading desk's list. Not the
 * course's: a term's worth of every assignment's work was read again on each
 * step from one student to the next.
 */
export function useAssignmentSubmissionsState(courseId: string, courseworkId: string): SubmissionRow[] | null {
  return useLiveQuery<SubmissionRow[] | null>(
    () =>
      query(collection(db, COLLECTIONS.submissions), where('courseId', '==', courseId), where('courseworkId', '==', courseworkId)),
    [courseId, courseworkId],
    {
      label: 'assignmentSubmissions',
      map: (snap) => snap.docs.map((d) => ({ id: d.id, ...read('submissions', d) })),
      empty: null,
    },
  );
}

/** One assignment's grades as staff are writing them, for the grading desk. */
export function useAssignmentGradesState(courseId: string, courseworkId: string): GradeRow[] | null {
  return useLiveQuery<GradeRow[] | null>(
    () => query(collection(db, COLLECTIONS.grades), where('courseId', '==', courseId), where('courseworkId', '==', courseworkId)),
    [courseId, courseworkId],
    {
      label: 'assignmentGrades',
      map: (snap) => snap.docs.map((d) => ({ id: d.id, ...read('grades', d) })),
      empty: null,
    },
  );
}

/** One student's work in one course, for their page under it. */
export function useStudentCourseSubmissionsState(courseId: string, studentUid: string): SubmissionRow[] | null {
  return useLiveQuery<SubmissionRow[] | null>(
    () => query(collection(db, COLLECTIONS.submissions), where('courseId', '==', courseId), where('studentUid', '==', studentUid)),
    [courseId, studentUid],
    {
      label: 'studentCourseSubmissions',
      map: (snap) => snap.docs.map((d) => ({ id: d.id, ...read('submissions', d) })),
      empty: null,
    },
  );
}

/** One student's grades in one course as staff are writing them. */
export function useStudentCourseGradesState(courseId: string, studentUid: string): GradeRow[] | null {
  return useLiveQuery<GradeRow[] | null>(
    () => query(collection(db, COLLECTIONS.grades), where('courseId', '==', courseId), where('studentUid', '==', studentUid)),
    [courseId, studentUid],
    {
      label: 'studentCourseGrades',
      map: (snap) => snap.docs.map((d) => ({ id: d.id, ...read('grades', d) })),
      empty: null,
    },
  );
}

export interface SubmissionEventRow extends SubmissionEventDoc {
  id: string;
}

/**
 * One student's hand-ins and take-backs on one assignment, oldest first — the
 * history staff see on the work. The course is in the query because the rule
 * reads it: a staff list is allowed only for a course they manage.
 */
export function useSubmissionEventsState(courseId: string, courseworkId: string, studentUid: string): SubmissionEventRow[] | null {
  return useLiveQuery<SubmissionEventRow[] | null>(
    () =>
      query(
        collection(db, COLLECTIONS.submissionEvents),
        where('courseId', '==', courseId),
        where('courseworkId', '==', courseworkId),
        where('studentUid', '==', studentUid),
      ),
    [courseId, courseworkId, studentUid],
    {
      label: 'submissionEvents',
      map: (snap) =>
        snap.docs.map((d) => ({ id: d.id, ...read('submissionEvents', d) })).sort((a, b) => a.at - b.at),
      empty: null,
    },
  );
}

export type CourseworkInput = {
  title: string;
  instructions: string;
  dueDate: string;
  lateUntil: string | null;
  grading: CourseworkGrading;
};

/**
 * `id` and `held`: for a new assignment's form, the id it reserved and the
 * files it shows as held under it, which join the assignment.
 */
export const createCoursework = call<CourseworkInput & { courseId: string; id?: string; held?: string[] }, { id: string }>(
  'createCoursework',
);
export const updateCoursework = call<
  CourseworkInput & {
    courseworkId: string;
    /** What the form was opened with; the server refuses the save if the assignment no longer matches. */
    ifUnchanged: CourseworkInput;
  },
  { id: string }
>('updateCoursework');
export const postCoursework = call<{ courseworkId: string }, { id: string; students: number }>('postCoursework');
export const closeCoursework = call<{ courseworkId: string }, unknown>('closeCoursework');
export const reopenCoursework = call<{ courseworkId: string }, unknown>('reopenCoursework');
export const deleteCoursework = call<{ courseworkId: string }, unknown>('deleteCoursework');
export const saveGrade = call<
  {
    courseworkId: string;
    studentUid: string;
    grade: Grade | null;
    feedback: string;
    /** The state the work was in on screen when this was graded; refused if it has moved since. */
    onState: SubmissionDoc['state'];
  },
  unknown
>('saveGrade');
export const returnWork = call<
  { courseworkId: string; studentUids: string[]; retry?: { dueDate: string; lateUntil: string | null } },
  /** `refused`: students whose work could not go back, and why; the rest went. */
  { returned: number; refused: { studentUid: string; reason: string }[] }
>('returnWork');
export const giveMoreTime = call<
  { courseworkId: string; studentUid: string; dueDate: string; lateUntil: string | null; reason: string },
  unknown
>('giveMoreTime');
export const setNotRequired = call<{ courseworkId: string; studentUid: string; reason: string | null }, unknown>(
  'setNotRequired',
);
