/**
 * Builds the service worker with a CORRECT precache manifest.
 *
 * Why this exists: vite-plugin-pwa builds the service worker in a pass that runs
 * before the client assets are written, so `self.__WB_MANIFEST` is injected while
 * `dist/client` still contains only the files copied from `public/`. The resulting
 * worker precaches the icons and the webmanifest but NOT index.html, the JS bundle
 * or the CSS — which is exactly the app shell the PWA needs in order to open
 * offline. The build reports this as a glob warning rather than an error, so it is
 * the kind of fault that ships quietly.
 *
 * This script runs AFTER the client build, when dist/client is complete:
 *   1. bundle src/sw.ts, leaving the `self.__WB_MANIFEST` reference intact,
 *   2. inject the real manifest with workbox-build,
 *   3. assert the shell is actually in it, and fail the build if it is not.
 *
 * Step 3 is the point. A silent empty precache is what we are defending against,
 * so this exits non-zero rather than warning.
 */

import { build } from 'vite';
import { injectManifest } from 'workbox-build';
import { readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderHeadersFile } from '../shared/security-headers.mjs';
import { loadEnvFile } from './lib/env.mjs';
import { headersFileProblem } from '../shared/security-headers.mjs';

/*
 * The CSP below is built from SUPABASE_URL. It lives in `.env.local`, which a
 * plain Node script does not read on its own, so without this the build emits
 * `connect-src 'self'` and the deployed app cannot reach Supabase at all.
 */
loadEnvFile();

const OUT_DIR = resolve('dist/client');
const TEMP_DIR = resolve('dist/.sw-build');

if (!existsSync(resolve(OUT_DIR, 'index.html'))) {
  console.error('build-sw: dist/client/index.html is missing. Run the client build first.');
  process.exit(1);
}

// 1. Bundle the service worker source. `self.__WB_MANIFEST` is a global reference,
//    so bundling leaves it untouched for workbox to replace.
await build({
  configFile: false,
  logLevel: 'warn',
  // Vite library builds preserve process.env, but Workbox runs in a browser service worker.
  define: { 'process.env.NODE_ENV': JSON.stringify('production') },
  build: {
    outDir: TEMP_DIR,
    emptyOutDir: true,
    target: 'es2022',
    minify: true,
    sourcemap: false,
    lib: {
      entry: resolve('src/sw.ts'),
      formats: ['es'],
      fileName: () => 'sw-bundled.js',
    },
    // A service worker must be a single file; no code splitting.
    rollupOptions: { output: { codeSplitting: false } },
  },
});

const swSrc = resolve(TEMP_DIR, 'sw-bundled.js');
const swDest = resolve(OUT_DIR, 'sw.js');

// 2. Inject the real precache manifest from the finished build output.
const { count, size, warnings } = await injectManifest({
  swSrc,
  swDest,
  globDirectory: OUT_DIR,
  // The PUBLIC app shell only. No private content is ever precached — the
  // service worker has no /api handler at all (see src/sw.ts).
  globPatterns: ['**/*.{js,css,html,svg,woff2,webmanifest}', 'icons/*.png'],
  globIgnores: [
    'sw.js',
    'sw.js.map',
    '**/node_modules/**',
    /*
     * KaTeX is NOT precached, and that is a deliberate trade for rural
     * connectivity. Precaching it added 440 KB to the install -- 259 KB of
     * JavaScript and 160 KB of fonts -- which EVERY teacher would download
     * before opening anything, including the ones who never teach maths.
     *
     * What it costs: a teacher who saves a maths lesson for offline use
     * without having opened any maths online will see the source text
     * (`x^2 + 3x`) instead of typeset notation. `src/components/Maths.tsx`
     * degrades to exactly that, so the meaning is present and only the
     * typesetting is missing. Once any maths lesson has been opened online the
     * runtime cache keeps it.
     *
     * The app shell was already 811 KB. Adding half as much again, for a
     * feature most lessons do not use, is the wrong default on a 2G
     * connection.
     */
    'assets/katex-*.js',
    'fonts/katex/**',
    /*
     * The school office is NOT precached either, for a simpler reason than
     * KaTeX: no teacher ever opens it, and nobody administers a school from a
     * phone in a field. It is a desk-and-wifi interface.
     *
     * THE HONEST SIZE, because the first figure written here was wrong by a
     * factor of seven. The office chunk is ~61 KB and excluding it takes the
     * precached shell from 988.9 to 935.3 KiB -- a real saving, and a modest
     * one. An earlier version of this comment claimed 1,372 -> 973 KiB, which
     * came from a chunking bug that had moved REACT ITSELF into the office
     * chunk: the entry looked smaller because the shell had been broken in
     * half, and the "saving" was a shell that could not boot offline at all.
     * See the chunk-naming comment in vite.config.ts.
     *
     * Most of those four screens' bulk is shared with the teacher app -- the UI
     * primitives, the API client, the formatters -- and shared code stays in the
     * entry chunk where both doors can reach it. 61 KB is what is genuinely
     * theirs alone.
     *
     * The name is not incidental: `chunkFileNames` in vite.config.ts names this
     * chunk so that this pattern can match it. Without that it would be
     * `index-<hash>.js` and unmatchable.
     */
    'assets/office-*.js',
  ],
  maximumFileSizeToCacheInBytes: 3 * 1024 * 1024,
});

for (const warning of warnings) console.warn(`build-sw: ${warning}`);

// 3. Prove the shell is really there. These three are what "opens offline" means.
const generated = readFileSync(swDest, 'utf8');
const required = ['index.html', '.js', '.css'];
const missing = required.filter((needle) => !generated.includes(needle));

if (generated.includes('__WB_MANIFEST')) {
  console.error('build-sw: the manifest placeholder was not replaced.');
  process.exit(1);
}
if (/\bprocess\.env\b/.test(generated)) {
  console.error('build-sw: the worker still references Node process.env.');
  process.exit(1);
}
if (missing.length > 0) {
  console.error(`build-sw: the precache manifest is missing ${missing.join(', ')}.`);
  process.exit(1);
}
if (count < 3) {
  console.error(`build-sw: only ${count} files precached; the app shell is incomplete.`);
  process.exit(1);
}

rmSync(TEMP_DIR, { recursive: true, force: true });
console.log(`build-sw: precached ${count} files (${(size / 1024).toFixed(1)} KiB).`);

/*
 * 4. Write the `_headers` file.
 *
 * Static assets bypass the Worker, so without this the HTML ships with no
 * Content-Security-Policy. Generated from the same definition the Worker uses,
 * so the two cannot drift.
 */
const headersFile = resolve(OUT_DIR, '_headers');
writeFileSync(
  headersFile,
  renderHeadersFile(process.env.SUPABASE_URL ?? process.env.VITE_SUPABASE_URL, true),
);

const written = readFileSync(headersFile, 'utf8');
const problem = headersFileProblem(written);
if (problem) {
  console.error(
    `build-sw: refusing to write _headers -- ${problem}.\n` +
      '          SUPABASE_URL was not set when this ran. Put it in .env.local,\n' +
      '          or export it before building.',
  );
  process.exit(1);
}

console.log('build-sw: wrote _headers with the security policy.');
