import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { zipSync, strToU8 } from 'fflate';
import { officeText } from '../../src/mcpFiles';
import { named } from '../../src/mcpNames';

const SRC = resolve(import.meta.dirname, '../../src');

/**
 * NOTHING AN ASSISTANT CALLS CAN CHANGE THE RECORD. The server runs with the
 * rights of every other function, so this holds the code itself: the files
 * the tools are made of name no way to write, and only the workbook links,
 * which keep their own hashes, touch the database directly. The sign-in's are
 * app-kit's, tested there.
 */
describe('the MCP tools only read', () => {
  const files = readdirSync(SRC).filter((f) => f.startsWith('mcp'));
  const source = (f: string) => readFileSync(resolve(SRC, f), 'utf8');
  const WRITES = /\b(?:runTransaction|batch|FieldValue|deleteObject|signPut|bulkWriter)\b|\.(?:set|update|delete|create|add)\(\s*(?:\{|\w+Ref|ref\b)|MEDIA_WRITE_SECRETS|Record\(/;

  it('finds a write where there is one', () => {
    expect(files).toEqual(expect.arrayContaining(['mcpTools.ts', 'mcpRecords.ts', 'mcpAnswers.ts', 'mcpFiles.ts']));
    expect(source('mcpWorkbooks.ts')).toMatch(WRITES);
    expect(source('overrides.ts')).toMatch(WRITES);
  });
  it.each(files.filter((f) => f !== 'mcpWorkbooks.ts'))('%s writes nothing', (f) => {
    expect(source(f)).not.toMatch(WRITES);
  });
  it('and the one that keeps hashes writes to its own collection alone', () => {
    const named = [...source('mcpWorkbooks.ts').matchAll(/COLLECTIONS\.(\w+)/g)].map((m) => m[1]);
    expect(new Set(named)).toEqual(new Set(['mcpDownloads']));
  });
});

describe('which one a teacher means', () => {
  const who = (names: string[], wanted: string) => named(names, wanted, (n) => [n]);

  it.each([
    // Never the middle of a word: another student's record is not an answer.
    ['Ali Raza', ['Syed Ali Raza', 'Khalid Raza'], ['Syed Ali Raza']],
    ['Ali Malik', ['Sara Malik'], []],
    ['Hikam I', ['Hikam I: Beginnings', 'Hikam Foundations'], ['Hikam I: Beginnings']],
    ['Arabic I', ['Arabic I', 'Arabic II', 'Arabic III'], ['Arabic I']],
    ['Session 1', ['Session 1 — Introduction', 'Session 10 — Review'], ['Session 1 — Introduction']],
    // The names people use for each other.
    ['ahmed khan', ['Ahmed Raza Khán', 'Ahmed Syed'], ['Ahmed Raza Khán']],
    ['khatib', ['Fátima Al-Khatib'], ['Fátima Al-Khatib']],
    ['Fatim', ['Fátima Al-Khatib', 'Omar'], ['Fátima Al-Khatib']],
    // Two it could be: both, for the caller to ask which.
    ['Fatima', ['Fatima Ahmed', 'Fatima Noor'], ['Fatima Ahmed', 'Fatima Noor']],
    ['fatima@example.com', ['fatima.ahmed@example.com'], []],
    ['  ', ['Anyone'], []],
  ])('%s, among %j', (wanted, names, meant) => expect(who(names, wanted)).toEqual(meant));
});

describe('what an office file says', () => {
  const office = (files: Record<string, string>) => officeText(zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strToU8(v)]))));

  it('a document, paragraph by paragraph', () => {
    expect(office({ 'word/document.xml': '<w:p><w:r><w:t>Sabr &amp; </w:t></w:r><w:r><w:t xml:space="preserve">shukr</w:t></w:r></w:p><w:p><w:t>صبر</w:t></w:p>' })).toBe('Sabr & shukr\nصبر');
  });
  it('slides in their order, the tenth after the second', () => {
    const slide = (t: string) => `<a:p><a:r><a:t>${t}</a:t></a:r></a:p>`;
    expect(office({ 'ppt/slides/slide10.xml': slide('ten'), 'ppt/slides/slide2.xml': slide('two') })).toBe('two\n\nten');
  });
  it('a file made to be slow to read is read at once', () => {
    const started = Date.now();
    office({ 'word/document.xml': '<w:t '.repeat(200_000) });
    expect(Date.now() - started).toBeLessThan(2_000);
  });
  it('unpacks nothing past its limit, so a zip bomb is an empty file', () => {
    expect(office({ 'word/document.xml': `<w:p><w:t>${'a'.repeat(31 * 2 ** 20)}</w:t></w:p>` })).toBe('');
  });
});
