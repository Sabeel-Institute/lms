import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ImportAccount, ImportResult, ImportStudent } from '@sabeel/shared';

const call = vi.fn();
vi.mock('./firebase', () => ({ functions: {} }));
vi.mock('firebase/functions', () => ({ httpsCallable: () => call }));
const { carryOver, importStudentsFor, retryResults, importUnfinished, planImport, runImport } = await import('./studentImport');

const row = (line: number, name: string, email: string) => ({ line, name, email });
const account = (email: string, name: string): [string, ImportAccount] => [email, { email, kind: 'student', uid: email, name, classes: {} }];

describe('what an import asks before it does anything', () => {
  const plan = planImport(
    [row(2, 'New Person', 'new@example.com'), row(3, 'Bilal Ali', 'b@example.com'), row(4, 'Aminah Khan', 'A@example.com'), row(5, 'Gone', 'g@example.com')],
    new Map([
      account('b@example.com', 'Bilal Ali'),
      account('a@example.com', 'AMINAH K'),
      ['g@example.com', { email: 'g@example.com', kind: 'refused', reason: 'Disabled.' }],
    ]),
  );

  it('asks only about the account whose name differs', () => {
    expect(plan.renames.map((r) => [r.row.line, r.current])).toEqual([[4, 'AMINAH K']]);
    expect(importStudentsFor(plan, new Map())).toBeNull();
  });

  it('keeps the name, takes the file’s, or takes the one typed', () => {
    const aminah = (choice: Parameters<typeof importStudentsFor>[1] extends ReadonlyMap<number, infer C> ? C : never) =>
      importStudentsFor(plan, new Map([[4, choice]]))?.find((s) => s.email === 'a@example.com');
    expect(aminah({ keep: true })).toEqual({ email: 'a@example.com', name: 'AMINAH K', renameFrom: null });
    expect(aminah({ keep: false, name: 'Aminah Khan' })).toEqual({ email: 'a@example.com', name: 'Aminah Khan', renameFrom: 'AMINAH K' });
    expect(aminah({ keep: false, name: ' ' })).toBeUndefined();
    // The server refuses the whole batch for one name too long.
    expect(aminah({ keep: false, name: 'x'.repeat(121) })).toBeUndefined();
  });

  it('never sends an account it may not touch', () => {
    expect(importStudentsFor(plan, new Map([[4, { keep: true }]]))?.map((s) => s.email)).not.toContain('g@example.com');
  });
});

describe('running it', () => {
  const students = Array.from({ length: 25 }, (_, i): ImportStudent => ({ email: `s${i}@example.com`, name: `S ${i}`, renameFrom: null }));
  const made = (email: string): ImportResult => ({ email, created: true, renamed: false, enrolled: ['c'], emailSent: true, problem: null });
  beforeEach(() => {
    call.mockReset();
    call.mockImplementation(({ students: batch }: { students: ImportStudent[] }) => Promise.resolve({ data: { results: batch.map((s) => made(s.email)) } }));
  });

  it('makes nobody after the person has left, but for those on their way', async () => {
    let left = false;
    await runImport(students, ['c'], () => {
      left = true;
    }, () => left);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it('Try again keeps what the run before did: the account it made, the email that did not go', () => {
    const first = { ...made('a@example.com'), emailSent: false };
    // The second run finds the account made and sends no email: it says neither.
    const again = { ...made('a@example.com'), created: false, enrolled: [], emailSent: null };
    expect(carryOver(first, again)).toMatchObject({ created: true, emailSent: false, enrolled: ['c'] });
    expect(carryOver(undefined, again)).toEqual(again);
  });

  it('a Try again cut short again keeps the rows it has not reached, and what each said', () => {
    const first = [{ ...made('a@example.com'), renamed: true }, { ...made('b@example.com'), emailSent: false }];
    const again = [{ ...made('a@example.com'), created: false, renamed: false, enrolled: [], emailSent: null }];
    expect(retryResults(first, again).map((r) => [r.email, r.created, r.renamed, r.emailSent])).toEqual([
      ['a@example.com', true, true, true],
      ['b@example.com', true, false, false],
    ]);
  });

  it('does not keep Try again open for a name a colleague changed meanwhile', () => {
    const moved = {
      ...made('a@example.com'),
      created: false,
      renamed: false,
      problem: 'Their name was changed by someone else meanwhile, so it was left as it is.',
      problemCode: 'name-moved' as const,
    };
    expect(importUnfinished([moved])).toBe(false);
    expect(importUnfinished([{ ...moved, problem: 'No such class.', problemCode: undefined }])).toBe(true);
  });
});
