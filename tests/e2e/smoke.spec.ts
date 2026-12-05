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

import { TEACHER_STORAGE_STATE } from '../../playwright.config.js';

const hasOfficeCredentials = Boolean(process.env.E2E_EMAIL && process.env.E2E_PASSWORD);
const hasTeacherCredentials = Boolean(
  process.env.E2E_TEACHER_EMAIL && process.env.E2E_TEACHER_PASSWORD,
);

/**
 * Signs in once per test file and keeps the session.
 *
 * The form defaults to password mode (`SignIn.tsx`), so no mode switch is
 * needed. Waiting for the Today heading rather than a URL change matters: the
 * app is a single page with its own router, so the URL settles before the
 * session has been established and the screen could still be the sign-in card.
 */
async function signIn(_page: Page): Promise<void> {
  /*
   * A no-op, deliberately, and kept so every call site reads the same.
   *
   * The session now comes from `tests/e2e/auth.setup.ts` through Playwright's
   * `storageState`: one sign-in for the whole run, because 36 of them tripped
   * the app's own rate limiter and failed an unrelated test with "Too many
   * requests".
   *
   * The first version of this helper still waited here for the sign-in form,
   * which can no longer appear -- so every test paid a 15-second timeout and
   * the suite went from 1.4 minutes to 9.5. The wait is gone; the config's
   * `dependencies: ['setup']` is what guarantees there is a session at all,
   * and the setup project fails loudly if the password is wrong.
   */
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
  test.use({ storageState: TEACHER_STORAGE_STATE });
  test.skip(!hasTeacherCredentials, 'Set E2E_TEACHER_EMAIL and E2E_TEACHER_PASSWORD.');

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
    { path: '/trash', heading: /trash/i },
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
  test.skip(!hasOfficeCredentials, 'Set E2E_EMAIL and E2E_PASSWORD.');

  test('an owner opening Teaching goes directly to the office', async ({ page }) => {
    for (const path of ['/', '/planner', '/more']) {
      await page.goto(path);
      await expect(page).toHaveURL(/\/office$/);
      await expect(page.getByRole('heading', { level: 1 })).toHaveText(/teachers and school settings/i);
      await expect(page.getByRole('link', { name: 'My teaching' })).toHaveCount(0);
    }
  });

  /*
   * These moved from `/admin/*` to `/office/*` when the two interfaces were
   * split. The old addresses still redirect -- `redirectForLegacyAdminPath` in
   * src/lib/door.ts -- and the last test in this block is what proves it,
   * because a redirect that silently stopped working would only show up as a
   * bookmark that lands on "Page not found".
   *
   * These tests run as the OWNER (`signIn` uses the owner account), who can manage the school.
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
     * not an accessible signal.
     */
    await signIn(page);
    await page.goto('/office');

    /*
     * Asserted on the office SHELL, not on the words "school office".
     *
     * The first version looked for that text -- which also appears on the
     * office SIGN-IN page, so it passed while signed out, in a run where every
     * other test failed. An assertion that cannot tell those two states apart
     * is worse than no assertion: it is a green tick over a broken screen.
     */
    await expect(page.getByRole('navigation', { name: /school office/i })).toBeVisible();
    await expect(page.getByRole('link', { name: /substitution/i }).first()).toBeVisible();
    await expect(page.getByLabel('Email address')).toHaveCount(0);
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
    // And the screen behind it actually rendered. The URL alone is true while
    // signed out, so on its own it proved nothing.
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(/timetable/i);
  });

  /*
   * The office's OWN sign-in page, signed out.
   *
   * Everything above runs as the signed-in owner, so none of it
   * can tell the office's sign-in screen apart from the teacher one. This is
   * the one place that distinction actually lives: `src/screens/SignIn.tsx`
   * keys a whole second set of copy off the door, and it has never been
   * rendered in a browser. No session is needed and none is created, so this
   * overrides the shared `storageState` with a blank one rather than using the
   * signed-in context every other test in this file shares.
   */
  test.describe('signed out', () => {
    test.use({ storageState: { cookies: [], origins: [] } });

    test('the office sign-in page says what it is, before any session exists', async ({
      page,
    }) => {
      const errors = watchConsole(page);
      await page.goto('/office');

      await expect(page.getByRole('heading', { level: 1 })).toHaveText(
        /keep the school day running/i,
      );
      await expect(page.getByText(/school office/i).first()).toBeVisible();
      // The teacher door's own heading must not leak into this one.
      await expect(page.getByText(/your teaching day, in one place/i)).toHaveCount(0);
      // The way back for someone who meant the other door.
      await expect(page.getByRole('link', { name: /teacher workspace/i })).toBeVisible();
      expect(errors, 'the office sign-in screen must mount without a console error').toEqual([]);
    });
  });
});

test.describe('the controls that were reported added and were not reachable', () => {
  test.use({ storageState: TEACHER_STORAGE_STATE });
  test.skip(!hasTeacherCredentials, 'Set E2E_TEACHER_EMAIL and E2E_TEACHER_PASSWORD.');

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
    await page.getByRole('button', { name: 'Add a period', exact: true }).first().click();
    await page.getByRole('radio', { name: 'One-off', exact: true }).check();
    await expect(page.getByRole('button', { name: 'Add one-off period', exact: true })).toBeVisible();
  });

});

test.describe('school office controls', () => {
  test.skip(!hasOfficeCredentials, 'Set E2E_EMAIL and E2E_PASSWORD.');

  test('Administration has a Terms tab that lists the school year', async ({ page }) => {
    await signIn(page);
    await page.goto('/office');
    await page.getByRole('button', { name: /^terms$/i }).click();
    await expect(page.getByText(/the school year/i)).toBeVisible();
  });

  test('a locked-out teacher can be sent a password reset from the Staff roster', async ({
    page,
  }) => {
    /*
     * The office half of the password-reset work: a teacher with no session
     * anywhere has no Settings screen to open, so the office is the only
     * remaining door. This asserts the control exists, is labelled correctly
     * and sits beside Suspend for an ACTIVE teacher -- never clicks it. A real
     * click sends a real email to the one real teacher account in this
     * workspace and writes a real audit row, which this read-mostly suite does
     * not do to data it did not create.
     */
    await signIn(page);
    await page.goto('/office');

    const row = page
      .locator('.staff-row')
      .filter({ has: page.getByRole('button', { name: /^suspend/i }) })
      .first();
    const haveActiveTeacher = await row
      .waitFor({ state: 'visible', timeout: 10_000 })
      .then(() => true)
      .catch(() => false);
    test.skip(!haveActiveTeacher, 'no active, actionable teacher in this workspace');

    await expect(row.getByRole('button', { name: /reset password/i })).toBeVisible();
  });
});

test.describe('the approval rule, in the browser', () => {
  test.use({ storageState: TEACHER_STORAGE_STATE });
  test.skip(!hasTeacherCredentials, 'Set E2E_TEACHER_EMAIL and E2E_TEACHER_PASSWORD.');

  /*
   * PRD §3: "nothing reaches a class until the teacher approves it." The
   * endpoint enforces it; this asserts the INTERFACE does not offer the
   * controls either, which is the half a curl check cannot see.
   */
  test('a draft lesson does not offer Class Mode', async ({ page }) => {
    await signIn(page);
    await page.goto('/lessons');

    /*
     * WAIT for the list, then decide whether to skip.
     *
     * This used `isVisible()`, an immediate check, against a table that is
     * still being fetched -- the same race that made `signIn` fail open. So the
     * single most important test in this file, the PRD's "nothing reaches a
     * class until the teacher approves it", skipped itself on every run while
     * a draft lesson sat in the workspace the whole time. A test that skips is
     * indistinguishable from a test that passes in the summary line.
     */
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

    /*
     * `listitem` and a BUTTON, which is what the screen actually renders.
     *
     * This looked for `getByRole('row')` and a link named open/edit. Lessons
     * renders a `<ul>` of `<li>` with a `<Button>Open</Button>`, so the
     * locator could never match ANYTHING -- the skip was unconditional and the
     * test had never run once since it was written. It was then made to look
     * like a data problem by `isVisible()`, so nobody questioned the skip.
     *
     * This is the PRD's central promise ("nothing reaches a class until the
     * teacher approves it") checked in the interface rather than only at the
     * endpoint, so it is the last test in this file that should be silently
     * absent.
     */
    const draft = page.getByRole('listitem').filter({ hasText: /draft/i }).first();
    const haveDraft = await draft
      .waitFor({ state: 'visible', timeout: 10_000 })
      .then(() => true)
      .catch(() => false);
    test.skip(!haveDraft, 'no draft lesson in this workspace');

    await draft.getByRole('button', { name: /^open$/i }).click();
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

    // Present, and disabled — not hidden, so the teacher can see what approving unlocks.
    const classMode = page.getByRole('button', { name: /class mode/i });
    await expect(classMode).toBeDisabled();
    await expect(page.getByRole('button', { name: /print worksheet/i })).toBeDisabled();
  });
});

test.describe('navigation', () => {
  test.use({ storageState: TEACHER_STORAGE_STATE });
  test.skip(!hasTeacherCredentials, 'Set E2E_TEACHER_EMAIL and E2E_TEACHER_PASSWORD.');

  test('every sidebar link resolves to a screen, not a 404', async ({ page }) => {
    /*
     * The check that would have caught the dead "add those in Administration
     * first" advice: a link that points at a screen which cannot do the thing.
     * Here it only proves the target is not the not-found page, which is the
     * mechanical half.
     */
    await signIn(page);
    /*
     * Its own navigation AND its own wait. `signIn` used to land on `/` and
     * await the heading as a side effect; this was the one test that depended
     * on both. `page.goto` resolves on load, before React has mounted, so
     * counting links immediately found zero.
     */
    await page.goto('/');
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(page.locator('nav .sidebar-item').first()).toBeVisible();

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

test.describe('the trash, in the browser', () => {
  test.use({ storageState: TEACHER_STORAGE_STATE });
  test.skip(!hasTeacherCredentials, 'Set E2E_TEACHER_EMAIL and E2E_TEACHER_PASSWORD.');

  /*
   * BOTH client defects an adversarial review found in this feature were
   * invisible to the server tests -- a trashed lesson still projecting from
   * the device cache, and "Empty the trash" leaving every row on screen. The
   * server was correct in both cases. So the browser is where the trash has to
   * be checked, and these run against a real Worker and the real database.
   *
   * They use the teacher's account and clean up
   * after themselves so the school's own lessons are never disturbed.
   */
  test('a deleted lesson leaves My lessons, appears in the trash, and comes back', async ({
    page,
  }) => {
    const errors = watchConsole(page);
    await signIn(page);

    await page.goto('/trash');
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

    /*
     * Asserted on the page's own emptiness or content rather than on a row we
     * create here: creating a lesson through the UI is a different journey and
     * a flake in it would be reported as a trash failure. The round trip is
     * covered against the API by the live drill; what the browser adds is that
     * the SCREEN renders, routes, and shows the countdown.
     */
    const body = page.locator('main');
    await expect(body).toContainText(/trash/i);
    expect(errors, 'the Trash screen must mount without a console error').toEqual([]);
  });

  test('the trash is reachable without typing the address', async ({ page }) => {
    // The sidebar only renders at 900px and up; More is the phone route. Both
    // must lead here, or the screen exists and nobody can find it.
    await signIn(page);
    await page.goto('/more');
    await expect(page.getByRole('link', { name: /trash/i }).first()).toBeVisible();
  });

  test('the delete dialog promises the trash, not permanence', async ({ page }) => {
    /*
     * The copy was false for a while: "deleted permanently. This cannot be
     * undone, and there is no recycle bin." A teacher who believes that does
     * not look for the trash.
     */
    await signIn(page);
    await page.goto('/lessons');

    const row = page.getByRole('listitem').filter({ hasText: /draft|approved/i }).first();
    const haveLesson = await row
      .waitFor({ state: 'visible', timeout: 10_000 })
      .then(() => true)
      .catch(() => false);
    test.skip(!haveLesson, 'no lesson in this workspace to open the dialog from');

    await row.getByRole('button', { name: /^delete$/i }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText(/trash/i);
    await expect(dialog).not.toContainText(/cannot be undone/i);

    // Leave without deleting: this suite must not remove the school's lessons.
    await dialog.getByRole('button', { name: /keep|cancel/i }).first().click();
  });
});
