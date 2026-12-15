import { ALLOWED_EMAIL_DOMAIN, isAllowedStaffEmail } from './auth';

/**
 * IMPORTING STUDENTS FROM A SPREADSHEET, everything but the reading of the
 * file and the writing of the accounts: which row holds the headings, which
 * columns hold the name and the email, and what is wrong with each row.
 *
 * Pure, so the screen that previews an import and the tests that hold it read
 * the same answer. THE EMAIL ADDRESS IS THE KEY: names may repeat, an address
 * may not.
 */

/** The most rows one import takes: several classes' worth. */
export const MAX_IMPORT_ROWS = 500;
/** Rows sent to the server at a time: each makes an account and sends an email. */
export const IMPORT_BATCH = 10;
export const MAX_STUDENT_NAME = 120;

/** A sheet as read: its headings and the rows under them. */
export interface ImportSheet {
  headers: string[];
  rows: { /** Its number in the file, as the spreadsheet shows it. */ line: number; cells: string[] }[];
}

/** One column, or a first-name and a last-name column read together. */
export type NameColumn = number | readonly [number, number];
export interface ImportColumns {
  name: NameColumn | null;
  email: number | null;
}

const clean = (s: string) =>
  s
    .replace(/[\u200B-\u200D\u2060\uFEFF]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

export const cleanName = clean;
export const cleanEmail = (s: string) => clean(s).replace(/^mailto:/i, '').toLowerCase();

const EMAIL = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;
export const isEmailAddress = (email: string) => email.length <= 254 && EMAIL.test(email);

/**
 * The headings and the rows under them. The headings are the first row with
 * two filled cells, so a title above the table is passed over; a file whose
 * first such row already holds an address has no headings, and its columns
 * are lettered as the spreadsheet letters them.
 */
export function toImportSheet(grid: readonly (readonly string[])[]): ImportSheet {
  const filled = (r: readonly string[]) => r.filter((c) => clean(c)).length;
  const table = grid.findIndex((r) => filled(r) >= 2);
  const top = table >= 0 ? table : grid.findIndex((r) => filled(r) > 0);
  if (top < 0) return { headers: [], rows: [] };
  const headless = grid[top].some((c) => isEmailAddress(cleanEmail(c)));
  const width = Math.max(...grid.slice(top).map((r) => r.length));
  const headers = Array.from({ length: width }, (_, i) => (headless ? '' : clean(grid[top][i] ?? '')) || `Column ${letter(i)}`);
  const rows = grid
    .map((cells, i) => ({ line: i + 1, cells: Array.from({ length: width }, (_, c) => clean(cells[c] ?? '')) }))
    .slice(headless ? top : top + 1)
    .filter((r) => r.cells.some(Boolean));
  return { headers, rows };
}

function letter(i: number): string {
  return (i >= 26 ? letter(Math.floor(i / 26) - 1) : '') + String.fromCharCode(65 + (i % 26));
}

/** Somebody else's details beside the student's: who paid, or whose family it is. */
const NOT_THEIRS =
  /billing|shipping|pay(er|ment|or|ing)|buyer|purchas|donor|parent|guardian|mother|father|husband|wife|emergency|spouse|receipt|referr|teacher|card/i;
const THEIRS = /student|participant|attendee|learner|registrant/i;
/** A name, but of a thing. */
const NOT_A_PERSON = /user ?name|class|course|program|event|ticket|school|compan|business|organi[sz]ation|campaign|form|product|item|plan|group|team|level|file/i;
/** One column that asks for both names: "First and Last Name". */
const BOTH = /\bfirst\b.*\blast\b|\blast\b.*\bfirst\b/i;
const FIRST = /\b(first|given|fore) ?name\b|\b(first|given)$|^f ?name$/i;
const LAST = /\b(last|family|sur) ?name\b|\blast$|^l ?name$/i;

/** A heading in words, however a form or a database writes it: "firstName" and "first_name" are "first name". */
const inWords = (h: string) => h.replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2').replace(/[_./-]+/g, ' ').trim();

/** The columns that most likely hold the student's name and address; the person importing can change both. */
export function guessColumns(sheet: ImportSheet): ImportColumns {
  const share = (col: number, test: (v: string) => boolean) => {
    const values = sheet.rows.map((r) => r.cells[col]).filter(Boolean);
    return values.length ? values.filter(test).length / values.length : 0;
  };
  const best = (score: (h: string, i: number) => number): number | null => {
    const scored = sheet.headers.map((h, i) => ({ i, s: score(inWords(h), i) })).filter((x) => x.s > 0);
    return scored.sort((a, b) => b.s - a.s || a.i - b.i)[0]?.i ?? null;
  };
  const whose = (h: string) => (NOT_THEIRS.test(h) ? -4 : 0) + (THEIRS.test(h) ? 2 : 0);

  const email = best((h, i) => {
    const addresses = share(i, (v) => isEmailAddress(cleanEmail(v)));
    if (addresses < 0.3) return 0;
    // Never zero for a column of addresses: a billing address is a better
    // guess than none when it is the only one.
    return Math.max(0.1, 6 * addresses + (/e ?mail/i.test(h) ? 2 : 0) + whose(h));
  });

  const wordy = (i: number) => i !== email && share(i, (v) => /\p{L}{2}/u.test(v) && !v.includes('@') && v.length <= MAX_STUDENT_NAME) >= 0.5;
  const part = (which: RegExp) => best((h, i) => (which.test(h) && !BOTH.test(h) && wordy(i) ? Math.max(0.1, 6 + whose(h)) : 0));
  const first = part(FIRST);
  const last = part(LAST);
  const whole = best((h, i) => {
    if (!wordy(i) || i === first || i === last) return 0;
    const named = wholeName(h) ? 6 : /\bnames?\b/i.test(h) ? 3 : 0;
    if (NOT_A_PERSON.test(h)) return 0;
    // No heading says "name": two words in most cells is what is left to go on.
    const looks = share(i, (v) => /^\p{L}[\p{L}'’.-]*( \p{L}[\p{L}'’.-]*)+$/u.test(v));
    return named ? Math.max(0.1, named + looks + whose(h)) : /^Column [A-Z]+$/.test(h) && looks >= 0.6 ? looks : 0;
  });
  const pair = first !== null && last !== null ? ([first, last] as const) : null;
  // A FIRST AND A LAST NAME ARE SOMEBODY'S NAME FOR CERTAIN; a heading with
  // "name" in it may be anything's. So beside the two, one column stands only
  // if its heading says it is a whole name or the student's, and theirs are
  // not the student's two against somebody else's one.
  const heading = (i: number) => inWords(sheet.headers[i]);
  const sure = (i: number) => (wholeName(heading(i)) || THEIRS.test(heading(i))) && !NOT_THEIRS.test(heading(i));
  const name = pair && !(whole !== null && sure(whole)) ? pair : (whole ?? pair ?? first);
  return { name, email };
}

const wholeName = (h: string) => /full ?name/i.test(h) || BOTH.test(h) || /^names?$/i.test(h);

/** One row of the preview, as it stands: read from the sheet, then edited. */
export interface ImportRow {
  line: number;
  name: string;
  email: string;
}

export function importRows(sheet: ImportSheet, columns: ImportColumns): ImportRow[] {
  const at = (cells: string[], c: NameColumn | null) =>
    c === null ? '' : typeof c === 'number' ? cells[c] : clean(`${cells[c[0]]} ${cells[c[1]]}`);
  return sheet.rows
    .map((r) => ({ line: r.line, name: cleanName(at(r.cells, columns.name)), email: cleanEmail(at(r.cells, columns.email)) }))
    // A total or a note under the table is in neither column.
    .filter((r) => r.name || r.email);
}

/** What is wrong with each row that cannot be imported, by its line, in a sentence. */
export function importProblems(rows: readonly ImportRow[]): Map<number, string> {
  const out = new Map<number, string>();
  const first = new Map<string, number>();
  for (const r of rows) {
    const name = cleanName(r.name);
    const email = cleanEmail(r.email);
    if (!email) out.set(r.line, 'No email address.');
    else if (!isEmailAddress(email)) out.set(r.line, 'Not an email address.');
    else if (isAllowedStaffEmail(email, true)) out.set(r.line, `A ${ALLOWED_EMAIL_DOMAIN} address is a staff account.`);
    // THE FIRST ROW WITH AN ADDRESS STANDS, whether or not it has a name yet.
    else if (first.has(email)) out.set(r.line, `The same email address as row ${first.get(email)}.`);
    else {
      first.set(email, r.line);
      if (!name) out.set(r.line, 'No name.');
      else if (name.length > MAX_STUDENT_NAME) out.set(r.line, 'That name is too long.');
    }
  }
  return out;
}

/** Whether a name was typed with the shift key stuck, or never touched. */
export const isShouted = (name: string) => /\p{L}{2}/u.test(name) && (name === name.toUpperCase() || name === name.toLowerCase()) && name.toUpperCase() !== name.toLowerCase();

/** "AMINAH AL-KHATIB" as "Aminah Al-Khatib". Offered, never applied unasked. */
export const titleCaseName = (name: string) => name.toLowerCase().replace(/(^|[\s'’.-])(\p{L})/gu, (_, before: string, l: string) => before + l.toUpperCase());

// ------------------------------------------------------- with the server --

/** An address in the sheet that already has an account, as `checkStudentImport` answers. */
export type ImportAccount =
  | { email: string; kind: 'student'; uid: string; name: string; classes: Record<string, string> }
  /** An account no import may touch, and why, in a sentence. */
  | { email: string; kind: 'refused'; reason: string };

/** One student as `importStudents` takes it. */
export interface ImportStudent {
  email: string;
  name: string;
  /**
   * For an account that exists and is to take `name`: the name the person
   * importing saw when they chose that. A name changed since is kept. Null
   * leaves an existing account's name alone.
   */
  renameFrom: string | null;
}

export interface ImportResult {
  email: string;
  created: boolean;
  renamed: boolean;
  /** The classes this import put them in; one they were already in is not here. */
  enrolled: string[];
  /** Whether a new account's set-password email went; null when none was due. */
  emailSent: boolean | null;
  /** What was not done, in a sentence. */
  problem: string | null;
}
