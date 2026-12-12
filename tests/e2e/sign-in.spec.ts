/**
 * Exercise the shared entry with mock auth and profiles. The verified
 * membership, rather than the URL or the submitted email, drives navigation.
 */
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { Role } from '../../shared/constants.js';

test.use({ storageState: { cookies: [], origins: [] }, serviceWorkers: 'block' });

async function mockSignIn(page: Page, role: Role): Promise<void> {
  const user = {
    id: 'd6ccb0b0-09ed-4a3d-9e93-a6d84715cfd8',
    email: 'staff@example.test',
    displayName: 'Fixture User',
    preferredLanguage: 'en',
    onboarded: true,
  };
  const capabilities = { database: true, ai: false, push: false };
  const timezone = 'Asia/Kolkata';

  await page.route('**/auth/v1/**', async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname.endsWith('/token')) {
      return route.fulfill({ json: {
        access_token: 'synthetic',
        refresh_token: 'synthetic',
        expires_in: 3600,
        token_type: 'bearer',
        user,
      } });
    }
    if (pathname.endsWith('/otp')) {
      const body = route.request().postDataJSON() as { email: string; create_user: boolean };
      expect(body.create_user).toBe(false);
      if (body.email === user.email) return route.fulfill({ json: {} });
      return route.fulfill({
        status: 422,
        json: { code: 'otp_disabled', msg: 'Signups not allowed for otp' },
      });
    }
    return route.fulfill({ status: 404, json: {} });
  });

  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    switch (url.pathname) {
      case '/api/config':
        return route.fulfill({ json: {
          appName: 'LessonWell', timezone, capabilities, supabaseUrl: url.origin,
          supabaseAnonKey: 'synthetic', vapidPublicKey: null,
        } });
      case '/api/me':
        return route.fulfill({ json: {
          user, workspace: null, membership: { role, workspaceId: 'fixture-school', status: 'active' },
          capabilities,
        } });
      case '/api/today':
        return route.fulfill({ json: {
          date: '2026-12-12', timezone, day: null, tomorrow: null, quote: null, dueTasks: [], toPrepare: [],
        } });
      case '/api/subjects':
        return route.fulfill({ json: { subjects: [] } });
      case '/api/lessons':
        return route.fulfill({ json: { lessons: [] } });
      case '/api/admin/teachers':
        return route.fulfill({ json: { teachers: [] } });
      default:
        return route.fulfill({ status: 404, json: {} });
    }
  });
}

for (const { role, entry, target, heading, width } of [
  { role: 'teacher', entry: '/office', target: '/', heading: 'Today', width: 390 },
  { role: 'admin', entry: '/', target: '/office', heading: 'Teachers and school settings', width: 1440 },
  { role: 'super_admin', entry: '/admin', target: '/office', heading: 'Teachers and school settings', width: 390 },
] as const) {
  test(`the shared form sends a signed-in ${role} to their workspace`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await mockSignIn(page, role);
    await page.goto(entry);

    await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible();
    await expect(page.getByText('Sign in once to open Teaching or School Office based on your account.')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.getByLabel('Email address').fill('staff@example.test');
    // Not `exact: true`: the field's accessible name includes the required
    // marker ("Password *", from an `aria-hidden` span Chromium still folds
    // into the label's name-from-content), the same as every other required
    // field here and in auth.setup.ts. An earlier version of this test used
    // `exact: true` and never matched, so it never actually filled the field.
    await page.getByLabel('Password').fill('fixture-password');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();

    await expect(page).toHaveURL(new RegExp(`${target}$`));
    await expect(page.getByRole('heading', { level: 1, name: heading, exact: true })).toBeVisible();
  });
}

test('email link recovery has the same confirmation for known and unknown addresses', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await mockSignIn(page, 'teacher');
  await page.goto('/');

  const confirmation = page.getByText(/If that address has an account, a sign-in link is on its way/);
  for (const email of ['staff@example.test', 'unknown@example.test']) {
    await page.getByLabel('Email address').fill(email);
    await page.getByRole('button', { name: 'Forgotten your password?' }).click();
    await expect(page.getByLabel('Email address')).toHaveValue(email);
    await expect(page.getByLabel('Password')).toHaveCount(0);
    await page.getByRole('button', { name: 'Email me a sign-in link' }).click();
    await expect(confirmation).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await page.getByRole('button', { name: 'Back to sign in' }).click();
  }
});
