import { describe, expect, it } from 'vitest';
import { passesFilters } from './people';

describe('finding a student', () => {
  it('shows with both filters only who passes both', () => {
    const both = new Set(['noClass', 'neverSignedIn'] as const);
    expect(passesFilters({ classes: {} }, both)).toBe(true);
    expect(passesFilters({ classes: {}, firstSignedInAt: 1 }, both)).toBe(false);
    expect(passesFilters({ classes: { k: 'Hikam' } }, both)).toBe(false);
    expect(passesFilters({ classes: { k: 'Hikam' }, firstSignedInAt: 1 }, new Set())).toBe(true);
  });
});
