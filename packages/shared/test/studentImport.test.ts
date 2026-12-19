import { describe, expect, it } from 'vitest';
import { guessColumns, importProblems, importRows, isShouted, titleCaseName, toImportSheet } from '../src/studentImport';

/** What the screen shows first: the sheet read with the columns guessed. */
const read = (grid: string[][]) => {
  const sheet = toImportSheet(grid);
  return importRows(sheet, guessColumns(sheet)).map((r) => [r.line, r.name, r.email]);
};

describe('the first guess at the columns', () => {
  it('takes the first heading with “name” and the first with “email”', () => {
    expect(read([['Order', 'Full name', 'E-mail'], ['1', 'Aminah Khan', 'a@example.com']])).toEqual([[2, 'Aminah Khan', 'a@example.com']]);
  });

  it('passes over a title above the table, and keeps the file’s own row numbers', () => {
    expect(read([['Autumn sign-ups'], [], ['Full name', 'Email'], ['Aminah', 'a@example.com'], ['', ''], ['Bilal', 'b@example.com']])).toEqual([
      [4, 'Aminah', 'a@example.com'],
      [6, 'Bilal', 'b@example.com'],
    ]);
  });

  it('leaves for staff a column no heading names, a sheet with no headings among them', () => {
    expect(guessColumns(toImportSheet([['Student', 'Contact'], ['Aminah Khan', 'a@example.com']]))).toEqual({ name: null, email: null });
    expect(guessColumns(toImportSheet([['Aminah Khan', 'a@example.com']]))).toEqual({ name: null, email: null });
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

/*
 * NEVER A WRONG ONE IN SILENCE. A column left unguessed costs a tap; a wrong
 * one gives every student a relative's name or a payer's address with each
 * row looking right. Each of these was read wrongly once.
 */
