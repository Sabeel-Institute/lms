import { describe, expect, it } from 'vitest';
import { validateCreateStudent } from '../../src/students';

const base = { displayName: 'Fatima Ahmed', email: 'Fatima@Example.com ', courseIds: [] as unknown };

describe('validateCreateStudent', () => {
  it('refuses a name longer than anyone’s', () => {
    expect(() => validateCreateStudent({ ...base, displayName: 'x'.repeat(121) })).toThrow(/too long/);
  });

  it('normalises the name and address', () => {
    const out = validateCreateStudent({ ...base });
    expect(out).toEqual({ displayName: 'Fatima Ahmed', email: 'fatima@example.com', courseIds: [] });
  });

  it('keeps every class chosen, each once, and takes an empty list as no class', () => {
    expect(validateCreateStudent({ ...base, courseIds: ['a', ' b ', 'a'] }).courseIds).toEqual(['a', 'b']);
    expect(validateCreateStudent({ ...base, courseIds: [] }).courseIds).toEqual([]);
  });

  it('refuses an address on the staff domain — that is a Google identity, not a student', () => {
    // Created as a student first, a colleague's first Google sign-in is folded
    // into that account: no onUserCreate, no staffUsers row, no approval queue.
    for (const email of ['ali@oursabeel.com', 'Ali@OurSabeel.com', ' ali@oursabeel.com ']) {
      expect(() => validateCreateStudent({ ...base, email })).toThrow(/staff account/);
    }
    // A look-alike is still a student address.
    expect(validateCreateStudent({ ...base, email: 'ali@oursabeel.com.example.com' }).email).toBe(
      'ali@oursabeel.com.example.com',
    );
  });

  it('refuses a request that does not say its classes, rather than enrolling in none', () => {
    for (const bad of [null, 'abc', [''], ['   '], [42], ['a', null]]) {
      expect(() => validateCreateStudent({ ...base, courseIds: bad })).toThrow(/courseIds/);
    }
    // What a tab from before a student could join several sends.
    expect(() => validateCreateStudent({ ...base, courseId: 'abc', courseIds: undefined })).toThrow(/Reload/);
  });

  it('requires a name and an address', () => {
    expect(() => validateCreateStudent({ ...base, displayName: '  ' })).toThrow();
    expect(() => validateCreateStudent({ ...base, email: 'nope' })).toThrow();
  });
});
