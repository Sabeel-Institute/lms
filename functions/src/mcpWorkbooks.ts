/**
 * The two spreadsheets the app exports, for an assistant: a link that
 * downloads one, and its tabs as text.
 *
 * NO COPY IS KEPT. The link carries a random ticket, stored as a hash with
 * what it opens and for whom; the file is built when it is opened, from the
 * record as it stands, and only while that person is still staff.
 */
import { getFirestore } from 'firebase-admin/firestore';
import {
  AUDIT_PAGE,
  COLLECTIONS,
  buildXlsx,
  courseWorkbook,
  studentWorkbook,
  workbookFilename,
  workbookHistory,
  type WorkbookSpec,
} from '@sabeel/shared';
import { staffReader } from './mcpAccess';
import { expiry, newSecret, sha, type Response } from './mcpOauth';
import { Records } from './mcpRecords';

const TICKET_TTL_MS = 15 * 60 * 1000;

export interface WorkbookOf {
  kind: 'course' | 'student';
  id: string;
}
interface StoredTicket extends WorkbookOf {
  uid: string;
  madeAt: number;
  expiresAt: number;
}

/** A course's or a student's workbook as it stands now, or null when there is no such course or student. */
export async function workbookOf(records: Records, of: WorkbookOf): Promise<{ filename: string; spec: WorkbookSpec } | null> {
  const [courses, ctx] = await Promise.all([records.all('courses'), records.context()]);
  if (of.kind === 'course') {
    const course = courses.find((c) => c.id === of.id);
    if (!course) return null;
    const data = await records.courseData(course);
    return { filename: workbookFilename(`${course.name} — ${data.cohortName}`), spec: courseWorkbook(data, ctx) };
  }
  const student = (await records.all('students')).find((s) => s.id === of.id);
  if (!student) return null;
  const [enrolled, audit] = await Promise.all([
    records.where('enrollments', 'studentUid', [student.id]),
    records.audit({ field: 'targets.studentUid', value: student.id }, {}, AUDIT_PAGE),
  ]);
  const data = await Promise.all(
    courses.filter((c) => enrolled.some((e) => e.courseId === c.id)).map((c) => records.courseData(c, student.id)),
  );
  const label = (id: string) => {
    const d = data.find((x) => x.course.id === id);
    return d ? `${d.course.name} (${d.cohortName})` : null;
  };
  const spec = studentWorkbook(
    {
      student: { uid: student.id, name: student.displayName, email: student.email, status: student.status, createdAt: student.createdAt },
      courses: data,
      history: workbookHistory(audit.rows, label, { ...student, uid: student.id }),
      historyComplete: audit.complete,
    },
    ctx,
  );
  return { filename: workbookFilename(`${student.displayName} — ${ctx.today}`), spec };
}

/** A sheet as comma-separated text: dates as dates, shares as percentages. */
export function sheetCsv(rows: WorkbookSpec['sheets'][number]['rows']): string {
  const cell = (c: (typeof rows)[number][number]) => {
    if (c.v instanceof Date) return c.v.toISOString().replace('T', ' ').slice(0, c.style === 'datetime' ? 16 : 10);
    if (c.style === 'pct' && typeof c.v === 'number') return `${Math.round(c.v * 100)}%`;
    const s = String(c.v ?? '');
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return rows.map((r) => r.map(cell).join(',')).join('\n');
}

/** A new download link for one workbook, for this person. */
export async function workbookLink(base: string, uid: string, of: WorkbookOf): Promise<{ url: string; expiresAt: number }> {
  const ticket = newSecret();
  const until = expiry(TICKET_TTL_MS);
  await getFirestore()
    .collection(COLLECTIONS.mcpDownloads)
    .doc(sha(ticket))
    .set({ uid, madeAt: Date.now(), ...of, ...until });
  return { url: `${base}/mcp/workbook/${ticket}`, expiresAt: until.expiresAt };
}

/** The link, opened: the file, or why not. */
export async function downloadWorkbook(res: Response, ticket: string): Promise<void> {
  res.set({ 'Cache-Control': 'private, no-store', 'X-Robots-Tag': 'noindex' });
  const stored = (await getFirestore().collection(COLLECTIONS.mcpDownloads).doc(sha(ticket)).get()).data() as StoredTicket | undefined;
  const reader = stored && stored.expiresAt > Date.now() ? await staffReader(stored.uid, stored.madeAt) : null;
  const built = stored && reader ? await workbookOf(new Records(reader), stored) : null;
  if (!built) {
    res.status(404).type('text/plain').send('This download link has expired. Ask your assistant for a new one.');
    return;
  }
  const ascii = built.filename.replace(/[^\x20-\x7e]|["\\]/g, '_');
  res
    .set({
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(built.filename)}`,
    })
    .send(Buffer.from(buildXlsx(built.spec)));
}
