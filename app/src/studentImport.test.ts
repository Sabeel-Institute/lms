import { describe, expect, it, vi } from 'vitest';
import type { ImportAccount } from '@sabeel/shared';

vi.mock('./firebase', () => ({ functions: {} }));
const { importStudentsFor, planImport } = await import('./studentImport');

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
  });

  it('never sends an account it may not touch', () => {
    expect(importStudentsFor(plan, new Map([[4, { keep: true }]]))?.map((s) => s.email)).not.toContain('g@example.com');
  });
});
