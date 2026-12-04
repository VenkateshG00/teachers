/**
 * A teacher's week, in a real browser.
 *
 * This is the check that the two habits already in place cannot make. Unit
 * tests cover the logic beneath the components; grepping the built bundle
 * proves a button's handler sits beside its label. Neither proves a screen
 * renders, and neither catches a screen that throws on mount — which is how a
 * whole feature once shipped querying two columns that do not exist and opened
 * blank.
 *
 * SAFETY. These run against the real Supabase project, because that is the only
 * one there is. So they are read-mostly ON PURPOSE:
 *
 *   - no test edits or deletes a row it did not create;
 *   - anything a test creates is prefixed `E2E ` and removed in the same test;
 *   - no test changes a lesson's or a quiz's status, because the owner's real
 *     quiz is approved and a test that left it a draft would have broken their
 *     data.
 *
 * Read `playwright.config.ts` for how to run them.
 */

import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';

const EMAIL = process.env.E2E_EMAIL ?? '';
const PASSWORD = process.env.E2E_PASSWORD ?? '';

test.skip(
  !EMAIL || !PASSWORD,
  'Set E2E_EMAIL and E2E_PASSWORD. They are not committed: this suite signs in as a real account.',
);

/**
 * Signs in once per test file and keeps the session.
 *
 * The form defaults to password mode (`SignIn.tsx`), so no mode switch is
 * needed. Waiting for the Today heading rather than a URL change matters: the
 * app is a single page with its own router, so the URL settles before the
 * session has been established and the screen could still be the sign-in card.
 */
async function signIn(page: Page): Promise<void> {
  await page.goto('/');
  const email = page.getByLabel('Email address');
  if (await email.isVisible().catch(() => false)) {
    await email.fill(EMAIL);
    await page.getByLabel('Password').fill(PASSWORD);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  }
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
}

/** Fails loudly on a console error, which is how a mount crash shows up. */
function watchConsole(page: Page): string[] {
  const errors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  page.on('pageerror', (error) => errors.push(String(error)));
  return errors;
}

test.describe('a teacher can reach every screen', () => {
  /*
   * One test per screen, each asserting a heading AND no console error. The
   * heading proves it rendered; the console proves it did not render by
   * swallowing an exception, which React will happily do for a failed fetch
   * while leaving the page looking merely empty.
   */
  const SCREENS: readonly { path: string; heading: RegExp }[] = [
    { path: '/', heading: /today/i },
    { path: '/planner', heading: /planner/i },
    { path: '/assistant', heading: /assistant/i },
    { path: '/resources', heading: /resources/i },
    { path: '/review', heading: /review/i },
    { path: '/syllabus', heading: /syllabus/i },
    { path: '/curriculum', heading: /classes/i },
    { path: '/lessons', heading: /lessons/i },
    { path: '/quizzes', heading: /quizzes/i },
    { path: '/history', heading: /class history/i },
    { path: '/after-class', heading: /after class/i },
    { path: '/tasks', heading: /tasks/i },
    { path: '/downloads', heading: /downloads/i },
    { path: '/settings', heading: /settings/i },
    { path: '/more', heading: /more/i },
  ];

  for (const screen of SCREENS) {
    test(`${screen.path} renders`, async ({ page }) => {
      const errors = watchConsole(page);
      await signIn(page);
      await page.goto(screen.path);
      await expect(page.getByRole('heading', { level: 1 })).toHaveText(screen.heading);
      expect(errors, `console errors on ${screen.path}`).toEqual([]);
    });
  }
});

test.describe('the school office screens', () => {
  /*
   * These moved from `/admin/*` to `/office/*` when the two interfaces were
   * split. The old addresses still redirect -- `redirectForLegacyAdminPath` in
   * src/lib/door.ts -- and the last test in this block is what proves it,
   * because a redirect that silently stopped working would only show up as a
   * bookmark that lands on "Page not found".
   *
   * These tests run as the OWNER (`signIn` uses the owner account), who is the
   * one person who sees both interfaces.
   */
  const OFFICE: readonly { path: string; heading: RegExp }[] = [
    { path: '/office', heading: /teachers and school settings/i },
    { path: '/office/classes', heading: /classes/i },
    { path: '/office/timetable', heading: /timetable/i },
    { path: '/office/term-report', heading: /term report/i },
    { path: '/office/substitute', heading: /substitution/i },
  ];

  for (const screen of OFFICE) {
    test(`${screen.path} renders`, async ({ page }) => {
      const errors = watchConsole(page);
      await signIn(page);
      await page.goto(screen.path);
      await expect(page.getByRole('heading', { level: 1 })).toHaveText(screen.heading);
      expect(errors, `console errors on ${screen.path}`).toEqual([]);
    });
  }

  test('the office says which interface it is, not only in its colour', async ({ page }) => {
    /*
     * A vacuous version of this test (an empty body) was written first and
     * would have passed forever. The assertion is the point: colour alone is
     * not an accessible signal, the owner holds both roles and will have both
     * open, and entering something in the SCHOOL timetable while believing you
     * are editing your own is the mistake this label prevents.
     */
    await signIn(page);
    await page.goto('/office');
    await expect(page.getByText(/school office/i).first()).toBeVisible();
  });

  test('an old /admin bookmark still arrives at the office', async ({ page }) => {
    await signIn(page);
    await page.goto('/admin/timetable');
    await expect(page).toHaveURL(/\/office\/timetable$/);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(/timetable/i);
  });

  test('a trailing slash is the office home, not its 404 page', async ({ page }) => {
    /*
     * `/admin/` is what an address-bar completion and a pasted link produce, and
     * it used to land inside the office on "That address does not match
     * anything", with no tab selected — from the very bookmark the redirect
     * exists to protect.
     */
    await signIn(page);
    await page.goto('/admin/');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(
      /teachers and school settings/i,
    );
  });

  test('an old deep link keeps its query string', async ({ page }) => {
    /*
     * The reason the redirect is a one-for-one prefix swap rather than a tidier
     * renaming: a saved link to ONE teacher's timetable has to keep opening
     * that teacher's timetable.
     */
    await signIn(page);
    await page.goto('/admin/timetable?teacher=00000000-0000-4000-8000-000000000000');
    await expect(page).toHaveURL(/\/office\/timetable\?teacher=/);
  });
});

test.describe('the controls that were reported added and were not reachable', () => {
  /*
   * Each of these is a button whose absence was once claimed to be a fix. They
   * are asserted to EXIST and to open what they say, which is the check that
   * grepping the bundle could not make.
   */

  test('Syllabus offers the spreadsheet import, and it opens', async ({ page }) => {
    await signIn(page);
    await page.goto('/syllabus');
    await page.getByRole('button', { name: /import from a spreadsheet/i }).click();
    await expect(page.getByRole('button', { name: /download the template/i })).toBeVisible();
  });

  test('Resources offers DIKSHA search', async ({ page }) => {
    await signIn(page);
    await page.goto('/resources');
    await expect(page.getByText(/diksha/i).first()).toBeVisible();
  });

  test('Classes & subjects offers adding a class and a subject of your own', async ({ page }) => {
    await signIn(page);
    await page.goto('/curriculum');
    await expect(page.getByRole('button', { name: /add a class/i }).first()).toBeVisible();
    await expect(page.getByRole('button', { name: /add one of your own/i })).toBeVisible();
  });

  test('the Planner offers a one-off period, and the dialog opens', async ({ page }) => {
    await signIn(page);
    await page.goto('/planner');
    await page.getByRole('button', { name: /add a one-off period/i }).first().click();
    await expect(page.getByRole('dialog')).toBeVisible();
  });

  test('Administration has a Terms tab that lists the school year', async ({ page }) => {
    await signIn(page);
    await page.goto('/office');
    await page.getByRole('button', { name: /^terms$/i }).click();
    await expect(page.getByText(/the school year/i)).toBeVisible();
  });
});

test.describe('the approval rule, in the browser', () => {
  /*
   * PRD §3: "nothing reaches a class until the teacher approves it." The
   * endpoint enforces it; this asserts the INTERFACE does not offer the
   * controls either, which is the half a curl check cannot see.
   */
  test('a draft lesson does not offer Class Mode', async ({ page }) => {
    await signIn(page);
    await page.goto('/lessons');

    const draft = page.getByRole('row').filter({ hasText: /draft/i }).first();
    test.skip(!(await draft.isVisible().catch(() => false)), 'no draft lesson in this workspace');

    await draft.getByRole('link', { name: /open|edit/i }).first().click();
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

    // Present, and disabled — not hidden, so the teacher can see what approving unlocks.
    const classMode = page.getByRole('button', { name: /class mode/i });
    await expect(classMode).toBeDisabled();
    await expect(page.getByRole('button', { name: /print worksheet/i })).toBeDisabled();
  });
});

test.describe('navigation', () => {
  test('every sidebar link resolves to a screen, not a 404', async ({ page }) => {
    /*
     * The check that would have caught the dead "add those in Administration
     * first" advice: a link that points at a screen which cannot do the thing.
     * Here it only proves the target is not the not-found page, which is the
     * mechanical half.
     */
    await signIn(page);
    const links = await page.locator('nav .sidebar-item').all();
    expect(links.length).toBeGreaterThan(5);

    for (const link of links) {
      const href = await link.getAttribute('href');
      if (!href || !href.startsWith('/')) continue;
      await page.goto(href);
      await expect(page.getByRole('heading', { level: 1 }), href).not.toHaveText(/page not found/i);
    }
  });
});
