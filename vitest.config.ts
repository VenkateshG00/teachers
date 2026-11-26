import { defineConfig } from 'vitest/config';

/**
 * Vitest is configured separately from the app build. Vite 8's `defineConfig` no
 * longer accepts a `test` key, and keeping them apart also means the test runner
 * does not drag the PWA plugin into every run.
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
