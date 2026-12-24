import { describe, expect, it } from 'vitest';
import { matchesName } from '../src';

describe('finding someone by name', () => {
  it('matches part of a name, any order, whatever the capitals and accents', () => {
    expect(matchesName('Fátima Al-Khatib', 'khat fat')).toBe(true);
    expect(matchesName('Fátima Al-Khatib', 'omar')).toBe(false);
    expect(matchesName('Anyone', '  ')).toBe(true);
  });
  it('skips a middle name nobody uses', () => {
    expect(matchesName('Ahmed Raza Khán', 'ahmed khan')).toBe(true);
  });
});
