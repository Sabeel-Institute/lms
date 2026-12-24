import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { zipSync, strToU8 } from 'fflate';
import { officeText } from '../../src/mcpFiles';
import { named } from '../../src/mcpNames';
import { redirectTarget } from '../../src/mcpOauth';

const SRC = resolve(import.meta.dirname, '../../src');

/**
 * NOTHING AN ASSISTANT CALLS CAN CHANGE THE RECORD. The server runs with the
 * rights of every other function, so this holds the code itself: the files
 * the tools are made of name no way to write, and only the sign-in and the
 * workbook links, which keep their own hashes, touch the database directly.
 */
describe('the MCP tools only read', () => {
  const files = readdirSync(SRC).filter((f) => f.startsWith('mcp'));
  const source = (f: string) => readFileSync(resolve(SRC, f), 'utf8');
  const WRITES = /\b(?:runTransaction|batch|FieldValue|deleteObject|signPut|bulkWriter)\b|\.(?:set|update|delete|create|add)\(\s*(?:\{|\w+Ref|ref\b)|MEDIA_WRITE_SECRETS|Record\(/;

  it('finds a write where there is one', () => {
    expect(files).toEqual(expect.arrayContaining(['mcpTools.ts', 'mcpRecords.ts', 'mcpAnswers.ts', 'mcpFiles.ts']));
    expect(source('mcpOauth.ts')).toMatch(WRITES);
    expect(source('mcpWorkbooks.ts')).toMatch(WRITES);
    expect(source('overrides.ts')).toMatch(WRITES);
  });
  it.each(files.filter((f) => !['mcpOauth.ts', 'mcpWorkbooks.ts'].includes(f)))('%s writes nothing', (f) => {
    expect(source(f)).not.toMatch(WRITES);
  });
  it('and the two that keep hashes write to their own collections alone', () => {
    for (const f of ['mcpOauth.ts', 'mcpWorkbooks.ts']) {
      const named = [...source(f).matchAll(/COLLECTIONS\.(\w+)/g)].map((m) => m[1]);
      expect(named.filter((c) => !c.startsWith('mcp'))).toEqual([]);
    }
  });
});

describe('where a sign-in may send its code', () => {
  it.each([
    ['https://claude.ai/api/mcp/auth_callback', { kind: 'site', host: 'claude.ai', name: 'Claude' }],
    ['https://claude.com/api/mcp/auth_callback', { kind: 'site', host: 'claude.com', name: 'Claude' }],
    ['https://chatgpt.com/connector/oauth/abc', { kind: 'site', host: 'chatgpt.com', name: 'ChatGPT' }],
    ['http://127.0.0.1:33418/callback', { kind: 'computer' }],
    ['http://localhost:5555/cb', { kind: 'computer' }],
    ['cursor://anysphere.cursor-mcp/oauth/callback', { kind: 'app', name: 'Cursor' }],
    // Any other site, by the address it is and never as an assistant we know.
    ['https://agent.example/cb', { kind: 'site', host: 'agent.example', name: null }],
    ['https://claude.ai.evil.example/cb', { kind: 'site', host: 'claude.ai.evil.example', name: null }],
    ['https://claude.ai:8443/cb', { kind: 'site', host: 'claude.ai:8443', name: null }],
  ])('%s', (uri, target) => expect(redirectTarget(uri)).toEqual(target));

  it.each([
    'https://claude.ai@evil.example/cb',
    'http://claude.ai/cb',
    'http://127.0.0.1.evil.example/cb',
    'javascript:alert(1)',
    'data:text/html,x',
    'file:///etc/passwd',
    'constructor',
    '',
    undefined,
  ])('never %s', (uri) => expect(redirectTarget(uri)).toBeNull());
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
