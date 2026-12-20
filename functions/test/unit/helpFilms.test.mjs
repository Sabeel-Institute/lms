import { describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * The LMS's films module against the shared recorder's check: every catalogued
 * film is scripted, and a website-only film names only its computer cut so the
 * recorder and publisher never ask for a phone cut of it.
 */
const REPO = resolve(import.meta.dirname, '../../..');
const tool = (path) => pathToFileURL(resolve(REPO, 'node_modules/@sabeel-institute/ci-tools', path)).href;

describe('the LMS help films', () => {
  it('records a website-only film on the computer only, and every film in the catalogue', async () => {
    const mod = (await import(pathToFileURL(resolve(REPO, 'scripts/tutorials/films.mjs')).href)).default;
    const { checkFilms, filmCuts } = await import(tool('lib/films/record.mjs'));
    expect(checkFilms(mod)).toEqual([]);
    const websiteOnly = mod.catalogue.filter((v) => v.websiteOnly).map((v) => v.id);
    expect(websiteOnly).toContain('staff-import-students');
    for (const id of websiteOnly) expect(filmCuts(mod, id)).toEqual(['computer']);
    expect(mod.films.find((f) => f.id === 'staff-import-students')?.steps.length).toBeGreaterThan(0);
  });
});
