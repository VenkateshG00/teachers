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
