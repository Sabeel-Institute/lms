import { getFirestore, type Query } from 'firebase-admin/firestore';
import {
  ACCOUNT_ACTIONS,
  COLLECTIONS,
  INSTITUTE_TIMEZONE,
  storedDoc,
  todayInZone,
  type AuditEntryDoc,
  type CourseData,
  type StoredCollection,
  type StoredDocs,
  type WorkbookContext,
  type WorkbookCourse,
} from '@sabeel/shared';
import type { Reader } from './mcpAccess';

/**
 * WHAT AN ASSISTANT MAY READ, and the only way the MCP tools read it.
 *
 * The server reads with the Admin SDK, which `firestore.rules` does not hold,
 * so this list is where "exactly what a teacher can read in the app" is kept:
 * `rules.mcp.test.ts` holds every collection on it to one the rules open to a
 * manager, and every one they close to staff off it. A student's unsent draft
 * and their bookmarks are theirs alone and are not here; neither are
 * notification devices, password-link requests, problem reports or this
 * server's own tokens.
 *
 * READ-ONLY BY WHAT IT OFFERS: there is no write here, and the tools have no
 * other door to the database (`mcpReadOnly.test.ts`).
 */
export const MCP_READS = [
  'staffUsers',
  'students',
  'cohorts',
  'courses',
  'enrollments',
  'sessions',
  'recordings',
  'assignments',
  'givenRecordings',
  'listeningProgress',
  'completions',
  'completionOverrides',
  'coursework',
  'courseworkTallies',
  'submissions',
  'submissionEvents',
  'grades',
  'handouts',
] as const satisfies readonly StoredCollection[];
type Readable = (typeof MCP_READS)[number];

export type Row<C extends StoredCollection> = StoredDocs[C] & { id: string };

/** The audit entries a person may read: the arms of /auditLog in firestore.rules. */
export function mayReadEntry(reader: Pick<Reader, 'uid' | 'admin'>, e: Pick<AuditEntryDoc, 'actorUid' | 'action' | 'courseId' | 'targets'>): boolean {
  return (
    reader.admin ||
    e.actorUid === reader.uid ||
    (ACCOUNT_ACTIONS.includes(e.action) && !!e.targets.studentUid) ||
    e.courseId !== null
  );
}

/** Firestore's `in` takes at most this many values. */
const IN_MAX = 30;

/** One request's reads: each question asked of the database once, whoever asks it. */
export class Records {
  readonly today = todayInZone(INSTITUTE_TIMEZONE);
  readonly #asked = new Map<string, Promise<unknown>>();

  constructor(readonly reader: Reader) {}

  #once<T>(key: string, ask: () => Promise<T>): Promise<T> {
    let answer = this.#asked.get(key) as Promise<T> | undefined;
    if (!answer) {
      answer = ask();
      this.#asked.set(key, answer);
    }
    return answer;
  }

  async #rows<C extends StoredCollection>(collection: C, q: Query): Promise<Row<C>[]> {
    return (await q.get()).docs.map((d) => ({ ...storedDoc(collection, d.data()), id: d.id }));
  }

  /** A whole collection: only the four small enough to be a directory. */
  all<C extends 'staffUsers' | 'students' | 'cohorts' | 'courses'>(collection: C): Promise<Row<C>[]> {
    return this.#once(collection, () => this.#rows(collection, getFirestore().collection(collection)));
  }

  /** The documents whose `field` is one of `values`. */
  async where<C extends Readable>(collection: C, field: keyof StoredDocs[C] & string, values: readonly string[]): Promise<Row<C>[]> {
    const wanted = [...new Set(values)].sort();
    const parts: Promise<Row<C>[]>[] = [];
    for (let i = 0; i < wanted.length; i += IN_MAX) {
      const some = wanted.slice(i, i + IN_MAX);
      parts.push(
        this.#once(`${collection} ${field} ${some.join()}`, () =>
          this.#rows(collection, getFirestore().collection(collection).where(field, 'in', some)),
        ),
      );
    }
    return (await Promise.all(parts)).flat();
  }

  /** The documents with these ids, those that exist. */
  async byId<C extends Readable>(collection: C, ids: readonly string[]): Promise<Row<C>[]> {
    const wanted = [...new Set(ids)].filter((id) => /^[\w-]{1,300}$/.test(id));
    if (wanted.length === 0) return [];
    const refs = wanted.map((id) => getFirestore().collection(collection).doc(id));
    const snaps = await this.#once(`${collection} # ${wanted.join()}`, () => getFirestore().getAll(...refs));
    return snaps.flatMap((s) => (s.exists ? [{ ...storedDoc(collection, s.data()!), id: s.id }] : []));
  }

  /**
   * Audit entries, newest first: those about a class, a student or a person's
   * own actions, or the whole log. `complete` is false when older ones exist.
   */
  async audit(
    ask: { field: 'courseId' | 'targets.studentUid' | 'actorUid'; value: string } | null,
    range: { from?: number; before?: number },
    max: number,
  ): Promise<{ rows: Row<'auditLog'>[]; complete: boolean }> {
    let q: Query = getFirestore().collection(COLLECTIONS.auditLog);
    if (ask) q = q.where(ask.field, '==', ask.value);
    if (range.from !== undefined) q = q.where('at', '>=', range.from);
    if (range.before !== undefined) q = q.where('at', '<', range.before);
    const rows = await this.#rows('auditLog', q.orderBy('at', 'desc').limit(max));
    return { rows: rows.filter((e) => mayReadEntry(this.reader, e)), complete: rows.length < max };
  }

  /** Everyone's name by uid, and the frame the workbooks' figures are worked out in. */
  async context(): Promise<WorkbookContext> {
    const [staff, students] = await Promise.all([this.all('staffUsers'), this.all('students')]);
    return {
      names: new Map([...staff, ...students].map((p) => [p.id, p.displayName])),
      timeZone: INSTITUTE_TIMEZONE,
      today: this.today,
      exportedAt: Date.now(),
      exportedBy: this.reader.name,
    };
  }

  /**
   * A class and everything the workbooks need of it, for every student or for
   * one: the same documents the app's export reads (`app/src/workbookData.ts`).
   */
  async courseData(course: WorkbookCourse, studentUid?: string): Promise<CourseData> {
    // One student's rows are read by the student, once for all their classes.
    const pinned = async <C extends 'enrollments' | 'assignments' | 'completions' | 'completionOverrides' | 'listeningProgress' | 'submissions' | 'grades'>(
      collection: C,
    ): Promise<Row<C>[]> => {
      if (!studentUid) return this.where(collection, 'courseId', [course.id]);
      return (await this.where(collection, 'studentUid', [studentUid])).filter((r) => r.courseId === course.id);
    };
    const [cohorts, sessions, recordings, enrollments, assignments, completions, overrides, progress, coursework, submissions, grades] =
      await Promise.all([
        this.all('cohorts'),
        this.where('sessions', 'courseId', [course.id]),
        this.where('recordings', 'courseId', [course.id]),
        pinned('enrollments'),
        pinned('assignments'),
        pinned('completions'),
        pinned('completionOverrides'),
        pinned('listeningProgress'),
        this.where('coursework', 'courseId', [course.id]),
        pinned('submissions'),
        pinned('grades'),
      ]);
    return {
      course,
      cohortName: cohorts.find((c) => c.id === course.cohortId)?.name ?? '',
      sessions,
      recordings,
      enrollments,
      assignments,
      completions,
      overrides,
      progress,
      coursework,
      submissions,
      grades,
    };
  }
}
