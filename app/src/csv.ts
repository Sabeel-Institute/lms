import Papa from 'papaparse';
import { cleanEmail, isEmailAddress } from '@sabeel/shared';

const SEPARATORS = [',', ';', '\t', '|'];

/**
 * A .csv's cells, row by row, blank rows included: each row is named by its
 * number in the file.
 *
 * THE SEPARATOR IS THE ONE THAT LEAVES EMAIL ADDRESSES ALONE IN THEIR CELLS,
 * since a file with none is no list of students. The reader's own guess goes
 * by how many columns each makes, and reads a short file of two columns, or
 * one with a title above it, as a single column.
 */
export function csvGrid(text: string): string[][] {
  // Excel's own note of the separator, which it does not show as a row.
  const said = /^\uFEFF?sep=(.)\r?\n/i.exec(text);
  if (said) return cells(text.slice(said[0].length), said[1]);
  const addresses = (separator: string) =>
    cells(text, separator, 100)
      .flat()
      .filter((c) => isEmailAddress(cleanEmail(c))).length;
  const [best] = SEPARATORS.map((separator) => ({ separator, n: addresses(separator) })).sort((a, b) => b.n - a.n);
  return cells(text, best.separator);
}

const cells = (text: string, delimiter: string, preview = 0): string[][] => Papa.parse<string[]>(text, { delimiter, preview }).data;
