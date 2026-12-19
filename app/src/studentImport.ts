import { httpsCallable } from 'firebase/functions';
import {
  IMPORT_BATCH,
  MAX_STUDENT_NAME,
  cleanEmail,
  cleanName,
  type ImportAccount,
  type ImportResult,
  type ImportRow,
  type ImportStudent,
} from '@sabeel/shared';
import { functions } from './firebase';

/** Every address that already has an account, and whose. */
export async function checkStudentImport(emails: string[]): Promise<Map<string, ImportAccount>> {
  const res = await httpsCallable<{ emails: string[] }, { accounts: ImportAccount[] }>(functions, 'checkStudentImport')({ emails });
  return new Map(res.data.accounts.map((a) => [a.email, a]));
}

/**
 * Sends the students a few at a time and reports after each few. A batch that
 * fails altogether (the connection went) stops there: what was done is in
 * `onProgress`, and running the import again finishes it, since every step is
 * safe to repeat. So does one whose person has gone (`stopped`): the batch on
 * its way finishes, and no more are sent.
 */
export async function runImport(
  students: ImportStudent[],
  courseIds: string[],
  onProgress: (results: ImportResult[]) => void,
  stopped: () => boolean,
): Promise<void> {
  const call = httpsCallable<{ students: ImportStudent[]; courseIds: string[] }, { results: ImportResult[] }>(
    functions,
    'importStudents',
    // Each makes accounts and sends emails; the client's default is 70 s.
    { timeout: 300_000 },
  );
  const done: ImportResult[] = [];
  for (let i = 0; i < students.length && !stopped(); i += IMPORT_BATCH) {
    const res = await call({ students: students.slice(i, i + IMPORT_BATCH), courseIds });
    done.push(...res.data.results);
    onProgress([...done]);
  }
}

/**
 * A row Try again sent again, read with what the run before did for it. The
 * server finds the account made then and reports neither the account nor its
 * email, which it does not send twice: without the earlier run's word, an
 * email that never went would vanish from the page, and nothing else says so.
 */
export function carryOver(before: ImportResult | undefined, now: ImportResult): ImportResult {
  if (!before) return now;
  return {
    ...now,
    created: now.created || before.created,
    renamed: now.renamed || before.renamed,
    emailSent: now.emailSent ?? before.emailSent,
    enrolled: [...new Set([...before.enrolled, ...now.enrolled])],
  };
}

/**
 * What the page shows as Try again answers: the run before's rows, each one
 * this run has reached read with its earlier outcome. Try again sends the same
 * list, so a run cut short again loses nothing the one before it said.
 */
export function retryResults(before: readonly ImportResult[], now: readonly ImportResult[]): ImportResult[] {
  const rows = new Map(before.map((r) => [r.email, r]));
  for (const r of now) rows.set(r.email, carryOver(rows.get(r.email), r));
  return [...rows.values()];
}

/** Whether anything is still owed another run; a kept name from a colleague is not. */
export function importUnfinished(results: readonly ImportResult[]): boolean {
  return results.some((r) => r.problem !== null && r.problemCode !== 'name-moved');
}

/** What to call a student whose account has another name: keep theirs, or this. */
export type NameChoice = { keep: true } | { keep: false; name: string };

export interface ImportPlan {
  /** Accounts to make. */
  fresh: ImportRow[];
  /** Accounts there already, under the same name. */
  known: ImportRow[];
  /** Accounts there already under another name: each needs an answer. */
  renames: { row: ImportRow; current: string }[];
  /** Accounts an import may not touch. */
  refused: { row: ImportRow; reason: string }[];
}

export function planImport(rows: readonly ImportRow[], accounts: ReadonlyMap<string, ImportAccount>): ImportPlan {
  const plan: ImportPlan = { fresh: [], known: [], renames: [], refused: [] };
  for (const row of rows) {
    const account = accounts.get(cleanEmail(row.email));
    if (!account) plan.fresh.push(row);
    else if (account.kind === 'refused') plan.refused.push({ row, reason: account.reason });
    else if (cleanName(account.name) === cleanName(row.name)) plan.known.push(row);
    else plan.renames.push({ row, current: account.name });
  }
  return plan;
}

/** The plan as the server takes it, or null while a name is still unanswered, or is one it would refuse. */
export function importStudentsFor(plan: ImportPlan, choices: ReadonlyMap<number, NameChoice>): ImportStudent[] | null {
  const out: ImportStudent[] = [...plan.fresh, ...plan.known].map((r) => ({ email: cleanEmail(r.email), name: cleanName(r.name), renameFrom: null }));
  for (const { row, current } of plan.renames) {
    const choice = choices.get(row.line);
    if (!choice) return null;
    const name = choice.keep ? current : cleanName(choice.name);
    if (!name || name.length > MAX_STUDENT_NAME) return null;
    out.push({ email: cleanEmail(row.email), name, renameFrom: choice.keep || name === current ? null : current });
  }
  return out;
}
