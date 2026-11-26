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
import { readFileSync, rmSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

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
  globIgnores: ['sw.js', 'sw.js.map', '**/node_modules/**'],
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
