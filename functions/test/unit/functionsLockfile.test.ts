import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * functions/package-lock.json is what Cloud Build installs from.
 *
 * A deploy uploads the functions directory alone, and without a lockfile in it
 * the Node buildpack generates one with `npm install --package-lock-only`. Its
 * npm crashes doing that here — "Cannot read properties of null (reading
 * 'edgesOut')", in arborist's peer resolution of vitest's optional peers — so
 * every function with no cached build layer failed to deploy (2026-10-15).
 * With the lockfile the buildpack runs `npm ci`, which resolves nothing.
 *
 * `npm ci` refuses a lockfile whose root block disagrees with package.json,
 * and that refusal would arrive at deploy time, after everything else passed:
 * `npx sabeel-ci check-app` (in CI) holds the root block to the manifest, and
 * this holds the lockfile to resolving what it declares. Regenerating the
 * lockfile: docs/DEPLOY.md.
 *
 * Paths resolve from the functions workspace, vitest's cwd here.
 */
const FUNCTIONS = resolve(import.meta.dirname, '..', '..');
const pkg = JSON.parse(readFileSync(resolve(FUNCTIONS, 'package.json'), 'utf8'));
const lock = JSON.parse(readFileSync(resolve(FUNCTIONS, 'package-lock.json'), 'utf8'));
const rootLock = JSON.parse(readFileSync(resolve(FUNCTIONS, '..', 'package-lock.json'), 'utf8'));

describe('the functions lockfile', () => {
  it('resolves every runtime dependency', () => {
    for (const name of Object.keys(pkg.dependencies)) {
      expect({ name, version: lock.packages[`node_modules/${name}`]?.version }).toEqual({
        name,
        version: expect.stringMatching(/^\d+\.\d+\.\d+/),
      });
    }
  });

  /**
   * Cloud Build installs from THIS lock, while Dependabot and CI use the root
   * lock. A transitive security bump in the root lock left this lock on the old
   * resolution because sync-functions-lock only pins direct dependencies; this
   * holds the patched families to the root lock so that drift cannot ship in a
   * backend deploy again.
   *
   * protobufjs is deliberately absent: the functions lock is newer (7.6.6)
   * than the root lock (7.6.5), and this test must not drag the deployed
   * backend backwards.
   */
  it('keeps security-patched transitive packages in step with the root lock', () => {
    for (const name of [
      'fast-xml-parser',
      'fast-xml-builder',
      'is-unsafe',
      'xml-naming',
      'websocket-driver',
      'websocket-extensions',
      'cross-spawn',
    ]) {
      expect(
        { name, version: lock.packages[`node_modules/${name}`]?.version },
        `${name} must match the root lock used by CI and Dependabot`,
      ).toEqual({
        name,
        version: rootLock.packages[`node_modules/${name}`]?.version,
      });
    }
  });
});
