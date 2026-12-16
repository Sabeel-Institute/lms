import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * THE BLOCKING SIGN-IN GATE DOES NO I/O. Identity Platform gives a blocking
 * function seven seconds including cold start and fails the sign-in if it
 * does not answer; a Firestore read or transaction awaited on every sign-in
 * could lock a student out over a note about them. First sign-in recording
 * lives in the app-triggered callable (`recordFirstSignIn`), not here.
 */
const SRC = readFileSync(resolve(import.meta.dirname, '../../src/signUpGate.ts'), 'utf8');
const code = SRC.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
const gate = code.slice(code.indexOf('export const beforeSignIn'));

describe('the blocking sign-in gate', () => {
  it('imports no Firestore/first-sign-in work and awaits nothing', () => {
    expect(gate).not.toBe('');
    expect(code).not.toMatch(/getFirestore|from '\.\/firstSignIn'|noteFirstSignIn/);
    expect(gate).not.toMatch(/\basync\b|\bawait\b/);
  });
});
