/**
 * Browser tests.
 *
 * WHY THESE EXIST. `docs/STATUS.md` has listed "no end-to-end browser test" as
 * a top gap for the life of the project, and every UI claim rested on code
 * review plus unit tests of the logic beneath the components. Twice that was
 * not enough: a DIKSHA button and a Class Mode button were both reported as
 * added when neither was reachable, which led to a habit of grepping the BUILT
 * bundle for each button's handler beside its label. That check is better than
 * nothing and it still cannot tell you whether a screen renders or whether a
 * click does what it says.
 *
 * HOW TO RUN THEM. Playwright is not installed in this repository yet; the
 * install and the browser download need to be approved once:
 *
 *     npm install -D @playwright/test
 *     npx playwright install chromium
 *     E2E_EMAIL=owner@school.example E2E_PASSWORD=... \
 *     E2E_TEACHER_EMAIL=teacher@school.example E2E_TEACHER_PASSWORD=... npm run test:e2e
 *
 * They are deliberately NOT part of `npm run verify`: they need a browser, a
 * running Worker and real credentials, none of which belong in the check that
 * runs before every commit.
 *
 * WHAT THEY RUN AGAINST. `wrangler dev --local` on 8787, which serves the built
 * client and talks to the real Supabase project — so they are read-mostly by
 * design. A test that creates something deletes it; nothing here edits a row it
 * did not create. See the note in tests/e2e/smoke.spec.ts.
 */

import { defineConfig, devices } from '@playwright/test';
import { join } from 'node:path';

/*
 * Where the one signed-in session is kept for the run. Written by
 * `tests/e2e/auth.setup.ts`, read by every other project.
 *
 * Under `test-results/`, which is git-ignored: the file contains a live
 * session token for a real account and must never be committed.
 */
export const STORAGE_STATE = join(process.cwd(), 'test-results/.auth/owner.json');

export const TEACHER_STORAGE_STATE = join(process.cwd(), 'test-results/.auth/teacher.json');

const PORT = Number(process.env.E2E_PORT ?? 8787);

export default defineConfig({
  testDir: './tests/e2e',
  // One worker: these share one real account, and a second browser signing in
  // and out underneath the first is a flake with no diagnostic value.
  workers: 1,
  fullyParallel: false,
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  reporter: [['list']],
  timeout: 45_000,
  expect: { timeout: 10_000 },
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    // A teacher's phone is the common case and the narrower width is where the
    // tab bar replaces the sidebar, so both navigations get exercised.
    viewport: { width: 1280, height: 900 },
  },
  /*
   * `setup` runs first and signs in once; `chromium` loads that session.
   *
   * Before this, every test signed in for itself -- several hundred requests
   * in under two minutes -- and the app's own rate limiter (240/minute on the
   * `api` bucket) began refusing them, failing an unrelated test with "Too
   * many requests". The suite was attacking the product, and it would have
   * worsened with every test added.
   */
  projects: [
    { name: 'setup', testMatch: /auth\.setup\.ts/ },
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'], storageState: STORAGE_STATE },
      dependencies: ['setup'],
    },
  ],
  webServer: {
    command: 'npm run build && npx wrangler dev --local --port ' + PORT,
    url: `http://127.0.0.1:${PORT}/api/health`,
    reuseExistingServer: !process.env.CI,
    timeout: 180_000,
  },
});
