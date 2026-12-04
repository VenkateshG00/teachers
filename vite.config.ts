import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';

/**
 * The product name is configurable (brief §"Keep the product name configurable").
 * It is baked into the manifest at build time and read by the client from the same source.
 */
const APP_NAME = process.env.VITE_APP_NAME ?? 'LessonWell';
const APP_SHORT_NAME = process.env.VITE_APP_SHORT_NAME ?? APP_NAME;

export default defineConfig({
  plugins: [
    react(),
    VitePWA({
      // injectManifest, not generateSW: we must own the fetch handler so that no
      // authenticated /api response or private file can ever be cached by the service
      // worker. See docs/adr/ADR-007-offline-strategy.md and security check 06/49.
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw.ts',
      registerType: 'prompt',
      injectRegister: null,
      injectManifest: {
        globPatterns: ['**/*.{js,css,html,svg,woff2}'],
        /*
         * The school office is NOT precached.
         *
         * It is an administrative interface used at a desk on wifi: offline
         * administration is not a thing anybody needs, and precaching it would
         * put ~3,750 lines of screens a teacher never opens into every phone's
         * install. The chunk is named `office` by `advancedChunks` below so this
         * pattern can name it; without that it would be `index-<hash>.js` and
         * unmatchable.
         *
         * tests/unit/bundle-split.test.ts asserts both halves of this — that the
         * chunk exists and that the precache manifest excludes it — because a
         * stray static import from the teacher shell would silently undo it.
         */
        /*
         * NOTE: this precache list is NOT the one that ships.
         *
         * scripts/build-sw.mjs rebuilds dist/client/sw.js after the client
         * build, because the plugin runs its injection pass before the client
         * assets exist and would precache the icons but not the app shell. Its
         * header explains why. Anything that must or must not be precached
         * belongs in THAT file's `globIgnores` -- including the office chunk,
         * which is excluded there. An hour went into discovering this by
         * excluding the chunk here and watching it keep appearing.
         */
        // Fail the build rather than silently shipping an unbounded precache.
        maximumFileSizeToCacheInBytes: 3 * 1024 * 1024,
      },
      manifest: {
        name: APP_NAME,
        short_name: APP_SHORT_NAME,
        description: 'Plan classes, prepare materials, and teach from saved lessons.',
        start_url: '/',
        scope: '/',
        display: 'standalone',
        orientation: 'any',
        background_color: '#faf9f7',
        theme_color: '#1f5f4f',
        lang: 'en',
        categories: ['education', 'productivity'],
        icons: [
          { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
          { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
          { src: '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      devOptions: { enabled: false },
    }),
  ],
  build: {
    outDir: 'dist/client',
    rolldownOptions: {
      output: {
        /*
         * Name the office's async chunk. RENAME ONLY -- this must not move a
         * single module.
         *
         * The first attempt used `advancedChunks: [{ name: 'office', test:
         * /src\/office\// }]` and it was WRONG in a way that would have shipped
         * a white screen. `advancedChunks` reassigns module-to-chunk placement
         * and drags the shared graph along with it: React, src/lib/router.tsx
         * and src/lib/app-state.tsx all ended up inside `office-<hash>.js`, the
         * entry chunk STATICALLY imported it, and index.html added a
         * `modulepreload` for it. Since the office chunk is deliberately left
         * out of the precache (scripts/build-sw.mjs), an installed PWA opened
         * without a network loaded the precached entry, failed to fetch a module
         * it could not start without, and rendered NOTHING -- no message, no
         * offline banner, not even the error screen, because React itself was in
         * the missing file. It hit teachers, not administrators.
         *
         * `chunkFileNames` only decides what a chunk is CALLED. The facade
         * module of the async chunk is the dynamically imported module, so this
         * matches the office and nothing else, and rolldown's own async
         * splitting is left to do the actual separation.
         *
         * Two tests exist because of that afternoon: one asserts the entry has
         * no static edge to the office chunk and index.html no modulepreload for
         * it, and one asserts every static import of the precached entry is
         * itself precached. The old test only checked which chunk a string was
         * in, which is exactly the thing that was fine while the app was broken.
         */
        chunkFileNames: (chunk) =>
          chunk.facadeModuleId?.includes('/src/office/')
            ? 'assets/office-[hash].js'
            : 'assets/[name]-[hash].js',
      },
    },
    // Security check 36: never publish source maps that reveal internal structure.
    sourcemap: false,
    target: 'es2022',
  },
  server: {
    port: 5173,
    proxy: {
      // Local dev: the Vite dev server proxies /api to `wrangler dev` so the client
      // sees the same single origin it will see in production.
      '/api': { target: 'http://127.0.0.1:8787', changeOrigin: false },
    },
  },
});
