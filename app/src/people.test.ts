import { describe, expect, it } from 'vitest';
import { matchesName, passesFilters } from './people';

describe('finding a student', () => {
  it('matches part of a name, any order, whatever the capitals and accents', () => {
    expect(matchesName('Fátima Al-Khatib', 'khat fat')).toBe(true);
    expect(matchesName('Fátima Al-Khatib', 'omar')).toBe(false);
    expect(matchesName('Anyone', '  ')).toBe(true);
  });

  it('shows with both filters only who passes both', () => {
    const both = new Set(['noClass', 'neverSignedIn'] as const);
    expect(passesFilters({ classes: {} }, both)).toBe(true);
    expect(passesFilters({ classes: {}, firstSignedInAt: 1 }, both)).toBe(false);
    expect(passesFilters({ classes: { k: 'Hikam' } }, both)).toBe(false);
    expect(passesFilters({ classes: { k: 'Hikam' }, firstSignedInAt: 1 }, new Set())).toBe(true);
  });
});
