/**
 * Sign in ONCE for the whole browser run, and save the session.
 *
 * WHY THIS EXISTS. Every test in `smoke.spec.ts` called `signIn()`, which
 * loaded `/`, authenticated against Supabase and then fetched the config, the
 * profile and the screen's own data. At 35 tests that is several hundred
 * requests in under two minutes, and the app's own rate limiter — 240 requests
 * a minute on the `api` bucket, `worker/ratelimit.ts` — started refusing them.
 * The suite failed with "LessonWell could not start: Too many requests", on a
 * test that had nothing to do with the change being made.
 *
 * It was the suite attacking the product, and it would have got worse with
 * every test added — the most demoralising kind of flake, because the failure
 * names an innocent screen.
 *
 * Playwright's `storageState` is the ordinary answer: this project runs first,
 * signs in once, and writes the browser's cookies and local storage to a file
 * that every other project loads. One sign-in per run instead of one per test.
 * The Supabase session lives in local storage, so it rides along.
 */

import { test as setup, expect } from '@playwright/test';
import { STORAGE_STATE, TEACHER_STORAGE_STATE } from '../../playwright.config.js';

const accounts = [
  {
    name: 'office',
    email: process.env.E2E_EMAIL,
    password: process.env.E2E_PASSWORD,
    heading: /teachers and school settings/i,
    state: STORAGE_STATE,
  },
  {
    name: 'teacher',
    email: process.env.E2E_TEACHER_EMAIL,
    password: process.env.E2E_TEACHER_PASSWORD,
    heading: /^today$/i,
    state: TEACHER_STORAGE_STATE,
  },
];

for (const account of accounts) {
  setup(`sign in once as ${account.name}`, async ({ page }) => {
    if (!account.email || !account.password) {
      setup.skip(true, `Set the ${account.name} browser test credentials.`);
      return;
    }

    await page.goto('/');
    await page.getByLabel('Email address').fill(account.email);
    await page.getByLabel('Password').fill(account.password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(account.heading, {
      timeout: 30_000,
    });
    await page.context().storageState({ path: account.state });
  });
}
