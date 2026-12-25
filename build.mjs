// Writes dist/: the ES module, the <script> build, the service worker and the types.
import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import process from 'node:process';
import { build } from 'esbuild';

const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
const shared = {
  bundle: true,
  // The browsers the README promises. Safari 14.0 is in too: esbuild only refuses it for a
  // destructuring bug (WebKit 220517) our code doesn't hit, and can't lower destructuring.
  target: ['chrome80', 'firefox74', 'safari14.1'],
  sourcemap: true,
  // KIRORA_SDK_VERSION lets a local build announce a version not yet released, e.g. to
  // try a feature Kirora only serves to newer SDKs. Releases never set it.
  define: {
    __SDK_VERSION__: JSON.stringify(process.env.KIRORA_SDK_VERSION || version),
    __SCRIPT_TAG__: 'false',
  },
};

rmSync('dist', { recursive: true, force: true });
// Independent, so built together.
await Promise.all([
  build({
    ...shared,
    entryPoints: ['src/index.ts'],
    format: 'esm',
    // The in-app code becomes a chunk of its own, loaded only with the inApp option.
    splitting: true,
    outdir: 'dist',
    chunkNames: 'chunks/[name]-[hash]',
  }),
  build({
    ...shared,
    entryPoints: ['src/cdn.ts'],
    format: 'iife',
    minify: true,
    outfile: 'dist/kirora.min.js',
    // Loads the in-app code from kirora-in-app.min.js (see src/in-app/lazy.ts).
    define: { ...shared.define, __SCRIPT_TAG__: 'true' },
  }),
  build({
    ...shared,
    entryPoints: ['src/in-app/in-app.ts'],
    format: 'esm',
    minify: true,
    outfile: 'dist/kirora-in-app.min.js',
  }),
  // Not minified: sites serve it from their own origin, so it stays readable there.
  build({
    ...shared,
    entryPoints: ['src/push/worker/kirora-sw.ts'],
    format: 'iife',
    outfile: 'dist/kirora-sw.js',
  }),
]);
execFileSync('tsc', ['-p', 'tsconfig.build.json'], { stdio: 'inherit' });
