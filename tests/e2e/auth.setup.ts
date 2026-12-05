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
import { STORAGE_STATE } from '../../playwright.config.js';

const EMAIL = process.env.E2E_EMAIL ?? '';
const PASSWORD = process.env.E2E_PASSWORD ?? '';

setup('sign in once', async ({ page }) => {
  setup.skip(!EMAIL || !PASSWORD, 'Set E2E_EMAIL and E2E_PASSWORD.');

  await page.goto('/');

  const email = page.getByLabel('Email address');
  await email.waitFor({ state: 'visible', timeout: 30_000 });
  await email.fill(EMAIL);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();

  /*
   * The form disappearing is the only assertion that distinguishes "signed in"
   * from "still looking at the sign-in card". Without it a wrong password would
   * be saved as a perfectly valid logged-out session and every test would fail
   * somewhere else — which is exactly how this suite behaved before.
   */
  await expect(email).toBeHidden({ timeout: 30_000 });
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

  await page.context().storageState({ path: STORAGE_STATE });
});
