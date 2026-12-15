import { describe, expect, it } from 'vitest';
import { guessColumns, importProblems, importRows, isShouted, titleCaseName, toImportSheet } from '../src/studentImport';

/** What the screen shows first: the sheet read with the columns guessed. */
const read = (grid: string[][]) => {
  const sheet = toImportSheet(grid);
  return importRows(sheet, guessColumns(sheet)).map((r) => [r.line, r.name, r.email]);
};

describe('finding the student in a sheet of somebody else’s making', () => {
  it('takes the student’s address, not the one that paid', () => {
    // A Zeffy export: the buyer beside the student, billing address first.
    expect(
      read([
        ['Order ID', 'Billing name', 'Billing email', 'Student full name', 'Student email', 'Amount'],
        ['1', 'Omar Khan', 'omar@example.com', 'Aminah Khan', 'aminah@example.com', '120'],
        ['2', 'Omar Khan', 'omar@example.com', 'Bilal Khan', 'bilal@example.com', '120'],
      ]),
    ).toEqual([
      [2, 'Aminah Khan', 'aminah@example.com'],
      [3, 'Bilal Khan', 'bilal@example.com'],
    ]);
  });

  it('takes a billing address when it is the only one', () => {
    expect(read([['Name', 'Billing email'], ['Aminah Khan', 'a@example.com']])).toEqual([[2, 'Aminah Khan', 'a@example.com']]);
  });

  it('joins a first and a last name', () => {
    expect(read([['Email', 'Last Name', 'First Name'], ['a@example.com', 'Khan', 'Aminah']])).toEqual([[2, 'Aminah Khan', 'a@example.com']]);
  });

  it('passes over a title above the table, and keeps the file’s own row numbers', () => {
    expect(read([['Autumn sign-ups'], [], ['Full name', 'Email'], ['Aminah', 'a@example.com'], ['', ''], ['Bilal', 'b@example.com']])).toEqual([
      [4, 'Aminah', 'a@example.com'],
      [6, 'Bilal', 'b@example.com'],
    ]);
  });

  it('reads a sheet with no headings', () => {
    expect(read([['Aminah Khan', 'a@example.com'], ['Bilal Ali', 'b@example.com']])).toEqual([
      [1, 'Aminah Khan', 'a@example.com'],
      [2, 'Bilal Ali', 'b@example.com'],
    ]);
  });

  it('does not take a course or a username for the student’s name', () => {
    const sheet = toImportSheet([['Course name', 'Username', 'Name', 'E-mail'], ['Hikam Foundations', 'aminah k', 'Aminah Khan', 'a@example.com']]);
    expect(guessColumns(sheet)).toEqual({ name: 2, email: 3 });
  });
});

describe('checking the rows', () => {
  it('lets a name repeat and an address not, whatever its capitals', () => {
    const problems = importProblems([
      { line: 2, name: 'Ali Khan', email: 'ali@example.com' },
      { line: 3, name: 'Ali Khan', email: 'ali.k@example.com' },
      { line: 4, name: 'A. Khan', email: 'ALI@example.com' },
    ]);
    expect([...problems]).toEqual([[4, 'The same email address as row 2.']]);
  });

  it('says what each row is missing', () => {
    const problems = importProblems([
      { line: 2, name: '', email: 'a@example.com' },
      { line: 3, name: 'Bilal', email: '' },
      { line: 4, name: 'Chandni', email: 'chandni at example.com' },
      { line: 5, name: 'Dawud', email: 'dawud@oursabeel.com' },
      { line: 6, name: 'Esma', email: 'esma@example.com' },
    ]);
    expect([...problems.keys()]).toEqual([2, 3, 4, 5]);
  });
});

describe('capitals', () => {
  it('puts a shouted name right, hyphens and apostrophes included', () => {
    expect(isShouted('AMINAH AL-KHATIB')).toBe(true);
    expect(titleCaseName("AMINAH AL-KHATIB O'NEIL")).toBe("Aminah Al-Khatib O'Neil");
  });

  it('leaves a name that is already right, and one in a script with no capitals', () => {
    expect(isShouted('Aminah McDonald')).toBe(false);
    expect(isShouted('آمنة خان')).toBe(false);
  });
});
