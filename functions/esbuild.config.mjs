// Bundles the Cloud Functions into a single lib/index.js.
//
// Why we bundle: `@sabeel/shared` is a private workspace package that is never
// published to npm, and `firebase deploy` ships ONLY the functions/ directory to
// Cloud Build. Any reference to `@sabeel/shared` in the deployed package.json makes
// Cloud Build's `npm install` 404. So we inline `@sabeel/shared` (and any other
// @sabeel/* workspace package) into the bundle and keep every real npm dependency
// external — those are installed from the registry by the buildpack as usual.
//
// Inlined FROM SOURCE, not from the package's compiled `lib/`: the shared
// package also holds app-only code, and only ESM input can be tree-shaken.
// Bundling the CommonJS `lib/` once kept a `require` of a package Cloud Build
// did not install, and every container failed its start-up probe (v0.7.0's
// first deploy). `bundleExternals.test.ts` holds the bundle's bare requires
// to the dependencies this package.json declares.
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
/** `@sabeel/<pkg>` → that workspace's `src/index.ts`. */
const workspaceSource = (specifier) =>
  join(dirname(require.resolve(`${specifier}/package.json`)), 'src', 'index.ts');

/** app-kit's parts that run here, by their source; its exports name only the compiled entries. */
const appKit = {
  '@sabeel-institute/app-kit/rich-text': 'src/rich-text/core/index.ts',
  '@sabeel-institute/app-kit/assistant-sign-in': 'src/assistant-sign-in/index.ts',
};
const appKitRoot = join(dirname(require.resolve('@sabeel-institute/app-kit/rich-text')), '../../..');

await build({
  entryPoints: ['src/index.ts'],
  outfile: 'lib/index.js',
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  sourcemap: true,
  logLevel: 'info',
  plugins: [
    {
      name: 'externalize-npm-deps',
      setup(b) {
        // Bare specifiers (not starting with "." or "/"). Bundle @sabeel/*
        // workspace packages; leave everything else (npm deps, node builtins)
        // external so it's required from node_modules at runtime.
        b.onResolve({ filter: /^[^./]/ }, (args) => {
          if (args.path.startsWith('@sabeel/')) return { path: workspaceSource(args.path) };
          // app-kit, from its TypeScript source like the workspaces: inlined
          // and tree-shaken, never a runtime require.
          if (Object.hasOwn(appKit, args.path)) return { path: join(appKitRoot, appKit[args.path]) };
          return { path: args.path, external: true };
        });
      },
    },
  ],
});
