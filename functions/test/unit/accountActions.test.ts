import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { ACCOUNT_ACTIONS } from '@sabeel/shared';

/**
 * The audit rows every staff member may read, stated twice: `firestore.rules`
 * cannot import TypeScript, and a manager's query asks for `ACCOUNT_ACTIONS`.
 * An action in the query and not in the rule refuses the whole history.
 */
const RULES = readFileSync(new URL('../../../firestore.rules', import.meta.url), 'utf8');

describe('the account-level audit actions', () => {
  it('are the same list in firestore.rules as in @sabeel/shared', () => {
    const list = /\(isStaff\(\) && resource\.data\.action in\s*\[([^\]]*)\]/.exec(RULES)?.[1];
    expect(list?.split(',').map((a) => a.trim().replace(/'/g, '')).sort()).toEqual([...ACCOUNT_ACTIONS].sort());
  });
});
