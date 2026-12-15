import { describe, expect, it } from 'vitest';
import { guessColumns, importRows, toImportSheet } from '@sabeel/shared';
import { csvGrid } from './csv';

/** The students a person sees listed for a file's text. */
const listed = (text: string) => {
  const sheet = toImportSheet(csvGrid(text));
  return importRows(sheet, guessColumns(sheet)).map((r) => [r.line, r.name, r.email]);
};
const PEOPLE = [
  [2, 'Aminah Khan', 'a@example.com'],
  [3, 'Bilal Ali', 'b@example.com'],
];

describe('a .csv, whatever separates its columns', () => {
  it.each([
    ['comma', ','],
    ['semicolon, as Excel saves it in much of Europe', ';'],
    ['tab', '\t'],
  ])('%s', (_what, d) => {
    // Two columns and a final line break: the shortest real file there is.
    expect(listed([`Name${d}Email`, `Aminah Khan${d}a@example.com`, `Bilal Ali${d}b@example.com`, ''].join('\r\n'))).toEqual(PEOPLE);
  });

  it('under a title and a blank line', () => {
    expect(listed('Autumn sign-ups\n\nName;Email\nAminah Khan;a@example.com\n')).toEqual([[4, 'Aminah Khan', 'a@example.com']]);
  });

  it('with a name written last name first', () => {
    expect(listed('Name;Email\nKhan, Aminah;a@example.com\n')).toEqual([[2, 'Khan, Aminah', 'a@example.com']]);
    expect(listed('Name,Email\n"Khan, Aminah",a@example.com\n')).toEqual([[2, 'Khan, Aminah', 'a@example.com']]);
  });

  it('with the line Excel writes to say which separator it used', () => {
    expect(listed('sep=;\r\nName;Email\r\nAminah Khan;a@example.com\r\nBilal Ali;b@example.com\r\n')).toEqual(PEOPLE);
  });
});
