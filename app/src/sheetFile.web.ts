import type { PickedSheet } from './sheetFileTypes';

/** A class list is a few kilobytes; a file this size is something else, and would hang the tab. */
const MAX_BYTES = 5 * 1024 * 1024;

/** Choose a .xlsx or .csv and read its first sheet. Null when nobody chose. */
export async function pickSheet(): Promise<PickedSheet | null> {
  const file = await choose();
  if (!file) return null;
  if (file.size > MAX_BYTES) throw new Error('That file is too large. A list of students is far smaller; check it is the right one.');
  if (/\.xlsx$/i.test(file.name)) return { name: file.name, grid: await readXlsx(file) };
  if (/\.(csv|tsv|txt)$/i.test(file.name)) return { name: file.name, grid: await readCsv(file) };
  throw new Error('Choose a .xlsx or .csv file. Open an older .xls in your spreadsheet app and save it as .xlsx.');
}

function choose(): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.xlsx,.csv,.tsv,.txt,text/csv';
    input.addEventListener('cancel', () => resolve(null));
    input.addEventListener('change', () => resolve(input.files?.[0] ?? null));
    input.click();
  });
}

// Each reader is loaded with the first file it is needed for, not with the app.

async function readXlsx(file: File): Promise<string[][]> {
  const { readSheet } = await import('read-excel-file/browser');
  let rows;
  try {
    rows = await readSheet(file);
  } catch {
    throw new Error('That file could not be read. It may be damaged or password-protected; save it again as .xlsx or .csv.');
  }
  return rows.map((r) => r.map((c) => (c === null ? '' : String(c))));
}

async function readCsv(file: File): Promise<string[][]> {
  const { default: Papa } = await import('papaparse');
  // Not skipping blank lines: each row is named by its number in the file.
  return Papa.parse<string[]>(decode(new Uint8Array(await file.arrayBuffer()))).data;
}

/** Excel saves a CSV in the machine's old code page as readily as in UTF-8, and names are where it shows. */
function decode(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1252').decode(bytes);
  }
}
