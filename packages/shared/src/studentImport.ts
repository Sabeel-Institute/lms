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
  const headingRow = (r: readonly string[]) => {
    const cells = r.map(clean).filter(Boolean);
    if (cells.length < 2 || cells.some((c) => isEmailAddress(cleanEmail(c)))) return false;
    return cells.every((c) => looksLikeNameHeading(c) || looksLikeEmailHeading(c));
  };
  // A real header can carry columns this app does not guess (Order ID,
  // Amount) beside the student's name and address. At least one name heading
  // and one email heading, with no address-like data cell, marks such a row.
  const pairedHeadingRow = (r: readonly string[]) => {
    const cells = r.map(clean).filter(Boolean);
    if (cells.length < 2 || cells.some((c) => isEmailAddress(cleanEmail(c)))) return false;
    return cells.some(looksLikeNameHeading) && cells.some(looksLikeEmailHeading);
  };
  let table = grid.findIndex((r) => filled(r) >= 2);
  // A title above the table can fill two cells ("Autumn 2026" and a list
  // name, or an address). If that row is not the headings and the next filled
  // row is, the next row is the header; the title is passed over like any
  // one-cell title.
  if (table >= 0 && !headingRow(grid[table])) {
    const next = grid.findIndex((r, k) => k > table && filled(r) > 0);
    if (next > table && (headingRow(grid[next]) || pairedHeadingRow(grid[next]))) table = next;
  }
  const top = table >= 0 ? table : grid.findIndex((r) => filled(r) > 0);
  if (top < 0) return { headers: [], rows: [] };
  // An address, or one mistyped (no space, an @), is never a heading: the
  // list has none, and starts at its first filled row, so a first student with
  // a blank or mistyped address is a row to put right rather than lost.
  const headless = grid[top].some((c) => isEmailAddress(cleanEmail(c)) || /^[^\s@]*@[^\s]*$/.test(clean(c)));
  const start = headless ? grid.findIndex((r) => filled(r) > 0) : top;
  const width = Math.max(...grid.slice(headless ? start : top).map((r) => r.length));
  const headers = Array.from({ length: width }, (_, i) => (headless ? '' : clean(grid[top][i] ?? '')) || `Column ${letter(i)}`);
  const rows = grid
    .map((cells, i) => ({ line: i + 1, cells: Array.from({ length: width }, (_, c) => clean(cells[c] ?? '')) }))
    .slice(headless ? start : top + 1)
    .filter((r) => r.cells.some(Boolean));
  return { headers, rows };
}

function letter(i: number): string {
  return (i >= 26 ? letter(Math.floor(i / 26) - 1) : '') + String.fromCharCode(65 + (i % 26));
}

/** A heading in words, however a form or a database writes it: "firstName", "first_name" and "Name (First)" are words alike. */
const inWords = (h: string) =>
  h
    .replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2')
    .replace(/[^\p{L}\p{N}'’]+/gu, ' ')
    .trim();

/** A heading's words, small, without a possessive: "Student's Name" asks for a student name. */
function headingWords(h: string): string[] {
  return inWords(h)
    .replace(/['’]s\b/gi, '')
    .replace(/['’]/g, '')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * THE WORDS A HEADING ASKING FOR A STUDENT'S NAME IS MADE OF. A heading with
 * any other word — "First language", "Last qualification", "Venue Name",
 * "Student Name on certificate", "Name of student who told you about us" — is
 * not read as a name column at all. Guessing only when the heading is wholly
 * about a name is what stops a likely-looking column being filled with a
 * product, a language or a relative.
 */
const NAME_WORDS = new Set([
  'name', 'names', 'fullname', 'fullnames',
  'first', 'given', 'fore', 'firstname', 'firstnames', 'givenname', 'givennames', 'forename', 'forenames',
  'last', 'family', 'sur', 'surname', 'surnames', 'lastname', 'lastnames', 'familyname', 'familynames',
  'middle', 'initial', 'initials', 'and', 'of', 'the', 'as', 'on', 'profile', 'required', 'optional',
  'what', 'is', 'was', 'your', 'my', 'our', 'please', 'enter', 'full', 'legal', 'preferred', 'complete',
  'student', 'students', 'participant', 'participants', 'attendee', 'attendees', 'learner', 'learners',
  'registrant', 'registrants', 'applicant', 'applicants', 'member', 'members',
  'child', 'children', 'ward', 'wards', 'daughter', 'daughters', 'son', 'sons',
  'billing', 'shipping', 'payer', 'pay', 'payment', 'buyer', 'buyers', 'purchaser', 'purchase', 'donor',
  'parent', 'parents', 'guardian', 'guardians', 'mother', 'father', 'mum', 'mom', 'dad', 'husband', 'wife',
  'emergency', 'spouse', 'receipt', 'card', 'cardholder', 'contact',
]);
const FIRST_WORDS = ['first', 'given', 'fore', 'firstname', 'firstnames', 'givenname', 'givennames', 'forename', 'forenames'];
const LAST_WORDS = ['last', 'family', 'sur', 'surname', 'surnames', 'lastname', 'lastnames', 'familyname', 'familynames'];

/**
 * A heading that names somebody else outright is never the student's column:
 * "other participants", "another student in your household", the person who
 * referred them, a teacher. Roles like a parent or a payer are a lower-ranked
 * guess instead, used only when the sheet has nothing of the student's own.
 */
const EXCLUDED_PERSON =
  /\b(other|others|another|someone|somebody|else|household|referred|referral|referrer|teacher|told|who|second|third|fourth|fifth|1st|2nd|3rd|4th|5th|additional|extra|alternate|alternative|duplicate)\b/;
const OTHER_PERSON =
  /\b(billing|shipping|payer|pay|payment|buyer|buyers|purchaser|purchase|donor|parent|parents|guardian|guardians|mother|father|mum|mom|dad|husband|wife|emergency|spouse|receipt|card|cardholder)\b/;
const THEIRS =
  /\b(student|students|participant|participants|attendee|attendees|learner|learners|registrant|registrants|applicant|applicants|member|members|child|children|ward|wards|daughter|daughters|son|sons)\b/;

/**
 * A trailing aside that asks nothing different — "Student name (English)" —
 * does not stop the base heading being about a name. An aside that names a
 * part of a name, another person, or a document the name is printed on is
 * kept, so "Name (First)", "Name (parent)" and "Student name (certificate)"
 * mean what they say and cannot beat a plain Name.
 */
const ASIDE_WORDS = new Set([
  'as', 'on', 'in', 'of', 'the', 'your', 'my', 'our', 'profile', 'required', 'optional', 'please', 'full',
  'legal', 'preferred', 'english', 'arabic', 'urdu',
]);
function nameHeadingWords(h: string): string[] {
  const all = headingWords(h);
  const trimmed = h.trim();
  if (!trimmed.endsWith(')')) return all;
  const open = trimmed.lastIndexOf('(');
  // A trailing aside: nothing closes it before the last character, and there is
  // a heading before it. Scanned with plain string operations so no regex runs
  // over untrusted heading text.
  if (open <= 0 || trimmed.indexOf(')', open) !== trimmed.length - 1) return all;
  const aside = headingWords(trimmed.slice(open + 1, -1));
  const part = new Set([...FIRST_WORDS, ...LAST_WORDS, 'middle', 'initial', 'initials', 'name', 'names', 'fullname', 'fullnames']);
  if (
    aside.length === 0 ||
    aside.some((w) => !ASIDE_WORDS.has(w)) ||
    aside.some((w) => part.has(w) || EXCLUDED_PERSON.test(w) || OTHER_PERSON.test(w) || THEIRS.test(w))
  ) {
    return all;
  }
  const base = headingWords(trimmed.slice(0, open));
  const baseAsks =
    base.length > 0 &&
    base.every((w) => NAME_WORDS.has(w)) &&
    base.some((w) => FIRST_WORDS.includes(w) || LAST_WORDS.includes(w) || ['name', 'names', 'fullname', 'fullnames'].includes(w));
  return baseAsks ? base : all;
}

/**
 * Whose a heading says it is: 2 the student's, 1 nobody's in particular,
 * 0 somebody else's, -1 never the student's. A role wins over "student":
 * "Parent of student email" is the parent's, not the student's.
 */
function whose(words: string[]): number {
  const text = words.join(' ');
  if (EXCLUDED_PERSON.test(text)) return -1;
  if (OTHER_PERSON.test(text)) return 0;
  if (THEIRS.test(text)) return 2;
  return 1;
}

/** All the heading's words belong to the vocabulary of asking for a name. */
const nameWords = (words: string[]) => words.length > 0 && words.every((w) => NAME_WORDS.has(w));
const asksFirst = (words: string[]) =>
  nameWords(words) && words.some((w) => FIRST_WORDS.includes(w)) && !words.some((w) => LAST_WORDS.includes(w));
const asksLast = (words: string[]) =>
  nameWords(words) && words.some((w) => LAST_WORDS.includes(w)) && !words.some((w) => FIRST_WORDS.includes(w));
/** One column that asks for a whole name: "Name", "Full Name", "First and Last Name". */
const asksWhole = (words: string[]) =>
  nameWords(words) &&
  !asksFirst(words) &&
  !asksLast(words) &&
  !words.some((w) => w === 'middle' || w === 'initial' || w === 'initials') &&
  words.some((w) => w === 'name' || w === 'names' || w === 'fullname' || w === 'fullnames');

/** A cell of a real heading row asking for a name, not a data value that happens to mention one. */
function looksLikeNameHeading(h: string): boolean {
  const words = nameHeadingWords(h);
  return words.length > 0 && words.every((w) => NAME_WORDS.has(w)) && (asksFirst(words) || asksLast(words) || asksWhole(words));
}

const EMAIL_HEADING_WORDS = new Set([
  'email', 'emails', 'emailaddress', 'e', 'mail', 'address', 'addresses', 'student', 'students', 'parent', 'parents',
  'guardian', 'guardians', 'personal', 'work', 'school', 'contact', 'primary', 'secondary', 'alternate', 'alternative',
  'preferred', 'other', 'official', 'billing', 'shipping', 'payer', 'purchaser',
]);
/** A cell of a real heading row asking for an address, not "No email" in a data cell. */
function looksLikeEmailHeading(h: string): boolean {
  const words = headingWords(h);
  if (words.length === 0 || !words.every((w) => EMAIL_HEADING_WORDS.has(w))) return false;
  return words.includes('email') || words.includes('emails') || words.includes('emailaddress') || (words.includes('e') && words.includes('mail'));
}

/** A name that is a thing's, not a person's: a course, a venue, a product. */
const THING =
  /\b(item|items|lineitem|product|products|course|courses|class|classes|program|programme|event|ticket|venue|coupon|category|school|company|business|organi[sz]ation|plan|level|group|team|city|town|country|state|province|address|street|title|subject)\b/;

interface Guess {
  i: number;
  tier: number;
}

/** The columns that most likely hold the student's name and address; the person importing can change both. */
export function guessColumns(sheet: ImportSheet): ImportColumns {
  /** Of the cells that are filled. */
  const share = (col: number, test: (v: string) => boolean) => {
    const values = sheet.rows.map((r) => r.cells[col]).filter(Boolean);
    return values.length ? values.filter(test).length / values.length : 0;
  };
  /** Of every row: a column filled in for one row of many is not an address column. */
  const shareAll = (col: number, test: (v: string) => boolean) =>
    sheet.rows.length ? sheet.rows.filter((r) => test(r.cells[col] ?? '')).length / sheet.rows.length : 0;
  const sameColumn = (a: number, b: number) => sheet.rows.every((r) => clean(r.cells[a] ?? '') === clean(r.cells[b] ?? ''));
  /**
   * ONE CLEAR WINNER, OR NOTHING. The highest-ranked columns; if the best is
   * one column (or several holding the same values) it is chosen, and if two
   * disagree the column is left for staff to pick rather than guessed.
   */
  const top = (candidates: Guess[]): { tier: number; i: number | null } | null => {
    if (candidates.length === 0) return null;
    const tier = Math.max(...candidates.map((c) => c.tier));
    const at = candidates.filter((c) => c.tier === tier);
    const agree = at.every((c) => sameColumn(c.i, at[0].i));
    return { tier, i: at.length === 1 || agree ? at[0].i : null };
  };

  /*
   * SOMEBODY ELSE'S ONLY WHEN NOBODY ELSE COULD BE THE STUDENT. At an adult
   * institute the person who paid is usually the student, so a payer's
   * column alone is a fair guess. Not beside a column that may hold the
   * student under a heading this does not know ("Pupil", "Learner", "Child 1
   * name"), nor with a student's own address column filled in for a few rows:
   * a parent's or a payer's details then stood in for every student, each
   * row looking right.
   */
  const addressCandidates = sheet.headers.flatMap((h, i) => {
    const addresses = shareAll(i, (v) => isEmailAddress(cleanEmail(v)));
    if (addresses < 0.3) return [];
    const tier = whose(headingWords(h));
    return tier < 0 ? [] : [{ i, tier }];
  });
  const ownEmail = top(addressCandidates.filter((c) => c.tier >= 1));
  const sparseOwn = sheet.headers.some(
    (h, i) => whose(headingWords(h)) === 2 && looksLikeEmailHeading(h) && shareAll(i, (v) => isEmailAddress(cleanEmail(v))) < 0.3,
  );
  const roleEmail = ownEmail || sparseOwn ? null : top(addressCandidates.filter((c) => c.tier === 0));
  const email = ownEmail?.i ?? roleEmail?.i ?? null;

  const wordy = (i: number) =>
    i !== email && share(i, (v) => /\p{L}{2}/u.test(v) && !v.includes('@') && v.length <= MAX_STUDENT_NAME) >= 0.5;
  const headings = sheet.headers.map((h, i) => {
    const words = nameHeadingWords(h);
    return { i, words, tier: whose(words) };
  });
  const nameColumns = headings.filter((h) => h.tier >= 0 && wordy(h.i));
  const looks = (i: number) => share(i, (v) => /^\p{L}[\p{L}'’.-]*( \p{L}[\p{L}'’.-]*)+$/u.test(v));
  /**
   * A column that may hold the student under a heading not read as a name:
   * names in its cells, and a heading that is not a thing's, a role's, or
   * missing from a sheet that has headings.
   */
  const unread = (i: number) => {
    const h = sheet.headers[i];
    const words = headingWords(h);
    if (whose(words) <= 0 || looksLikeNameHeading(h) || THING.test(words.join(' '))) return false;
    if (/^Column [A-Z]+$/.test(h) && !sheet.headers.every((x) => /^Column [A-Z]+$/.test(x))) return false;
    return i !== email && wordy(i) && looks(i) >= 0.6;
  };
  const someoneUnread = sheet.headers.some((_, i) => unread(i));

  const wholeCandidates: Guess[] = nameColumns.filter((h) => asksWhole(h.words)).map(({ i, tier }) => ({ i, tier }));
  const firstCandidates: Guess[] = nameColumns.filter((h) => asksFirst(h.words)).map(({ i, tier }) => ({ i, tier }));
  const lastCandidates: Guess[] = nameColumns.filter((h) => asksLast(h.words)).map(({ i, tier }) => ({ i, tier }));
  // NO HEADING NAMES A NAME COLUMN: two words in most cells is what is left to
  // go on, and only when that column is the sole text column beside the
  // address — a headless sheet with a course column must not make the course
  // the student's name.
  if (wholeCandidates.length === 0 && firstCandidates.length === 0 && lastCandidates.length === 0) {
    const wordyColumns = headings.filter((h) => wordy(h.i));
    const inferred = wordyColumns.filter(
      (h) => /^Column [A-Z]+$/.test(inWords(sheet.headers[h.i])) && looks(h.i) >= 0.6,
    );
    if (wordyColumns.length === 1 && inferred.length === 1) wholeCandidates.push({ i: inferred[0].i, tier: 1 });
  }

  const whole = top(wholeCandidates);
  const first = top(firstCandidates);
  const last = top(lastCandidates);
  const pair: { cols: readonly [number, number]; tier: number } | null =
    first?.i != null && last?.i != null ? { cols: [first.i, last.i], tier: Math.min(first.tier, last.tier) } : null;
  const pairAgrees = (wholeIndex: number, cols: readonly [number, number]) =>
    sheet.rows.every(
      (r) => cleanName(r.cells[wholeIndex] ?? '') === cleanName(`${r.cells[cols[0]] ?? ''} ${r.cells[cols[1]] ?? ''}`),
    );

  // A surname column of any heading ("Surname", "Second name", "Surname (if
  // different)"): with one in the sheet, a name column alone may be the
  // first name only.
  const surnameHeading = sheet.headers.some((h) => {
    const w = headingWords(h);
    return w.some((x) => LAST_WORDS.includes(x)) || (w.includes('second') && w.includes('name'));
  });
  const endsWith = (wholeIndex: number, lastIndex: number) =>
    sheet.rows.filter((r) => {
      const surname = cleanName(r.cells[lastIndex] ?? '').toLowerCase();
      return surname !== '' && cleanName(r.cells[wholeIndex] ?? '').toLowerCase().endsWith(surname);
    }).length >= sheet.rows.filter((r) => clean(r.cells[lastIndex] ?? '')).length / 2;

  let name: NameColumn | null;
  // Every reading is somebody else's, and a column may be the student's under
  // another heading: staff choose.
  const theirsOnly = [whole, first, last].every((g) => g === null || g.tier === 0);
  if (theirsOnly && someoneUnread) name = null;
  // "Name" beside "Surname" and no first-name column: the name column holds
  // the first name, unless its cells already end with the surname.
  else if (whole?.i != null && !first && last?.i != null) name = endsWith(whole.i, last.i) ? whole.i : [whole.i, last.i];
  else if (whole && pair) {
    if (whole.tier > pair.tier) name = whole.i;
    else if (pair.tier > whole.tier) name = pair.cols;
    // Two readings at the same rank: one name if they hold the same one, otherwise staff pick.
    else name = whole.i !== null && pairAgrees(whole.i, pair.cols) ? whole.i : null;
  } else if (pair) name = pair.cols;
  else if (whole) name = whole.i;
  // A first name alone, only where nothing in the sheet asks for a surname.
  else name = surnameHeading ? null : (first?.i ?? null);
  // A role's address with a student's name read from their own column, or
  // beside a column that may be the student: not theirs.
  const nameTier = name === null ? null : Math.min(...(typeof name === 'number' ? [name] : name).map((i) => whose(headings[i].words)));
  const keepRoleEmail = roleEmail !== null && nameTier !== 2 && !someoneUnread;
  return { name, email: ownEmail?.i ?? (keepRoleEmail ? (roleEmail?.i ?? null) : null) };
}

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

export type ImportProblemCode = 'name-moved';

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
  /**
   * A problem that is a colleague's change kept, not unfinished work: telling
   * the importer is useful, but repeating the import can never clear it.
   */
  problemCode?: ImportProblemCode;
}
