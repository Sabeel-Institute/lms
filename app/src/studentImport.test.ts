import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ImportAccount, ImportResult, ImportStudent } from '@sabeel/shared';

const call = vi.fn();
vi.mock('./firebase', () => ({ functions: {} }));
vi.mock('firebase/functions', () => ({ httpsCallable: () => call }));
const { importStudentsFor, importUnfinished, mergeResults, planImport, reconcileLostAnswer, runImport } = await import('./studentImport');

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

  it('a second run forgets nothing the first one found', () => {
    const first = [{ ...made('a@example.com'), emailSent: false }, made('b@example.com')];
    const second = [
      { ...made('a@example.com'), created: false, enrolled: [], emailSent: null },
      { ...made('b@example.com'), created: false, enrolled: ['d'], emailSent: null },
      made('c@example.com'),
    ];
    const all = mergeResults(first, second);
    expect(all.map((r) => [r.email, r.created, r.emailSent, r.enrolled])).toEqual([
      ['a@example.com', true, false, ['c']],
      ['b@example.com', true, true, ['c', 'd']],
      ['c@example.com', true, true, ['c']],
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
    const merged = mergeResults([], [moved]);
    expect(merged[0].problemCode).toBe('name-moved');
  });

  it('reads a lost batch’s effects from what the form knew before it retried', () => {
    const before = [made('earlier@example.com')];
    const now = [
      { ...made('earlier@example.com'), created: false, enrolled: [], emailSent: null },
      // Lost answer: the account exists now, but the server cannot say this run made it.
      { ...made('lost@example.com'), created: false, enrolled: [], emailSent: null },
      // A genuinely existing account from the plan is left as the server said.
      { ...made('known@example.com'), created: false, enrolled: [], emailSent: null },
      { ...made('failed@example.com'), created: false, enrolled: [], emailSent: null, problem: 'No such class.' },
    ];
    const fresh = new Set(['lost@example.com', 'failed@example.com', 'earlier@example.com']);
    const fixed = reconcileLostAnswer(now, before, fresh, ['c', 'd']);
    expect(fixed.map((r) => [r.email, r.created, r.enrolled, r.emailSent, r.problem])).toEqual([
      ['earlier@example.com', false, [], null, null],
      ['lost@example.com', true, ['c', 'd'], null, null],
      ['known@example.com', false, [], null, null],
      ['failed@example.com', false, [], null, 'No such class.'],
    ]);
  });
});
