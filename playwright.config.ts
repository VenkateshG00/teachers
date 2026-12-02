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
 *     E2E_EMAIL=you@school.example E2E_PASSWORD=... npm run test:e2e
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
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: 'npm run build && npx wrangler dev --local --port ' + PORT,
    url: `http://127.0.0.1:${PORT}/api/health`,
    reuseExistingServer: !process.env.CI,
    timeout: 180_000,
  },
});
