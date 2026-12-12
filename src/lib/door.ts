/**
 * Which front door a request came through.
 *
 * LessonWell has two interfaces on one origin: the teacher app at `/` and the
 * school office at `/office`. A teacher plans and teaches; the office runs the
 * school and, by decision, does not teach. Those are different jobs, so they get
 * different interfaces rather than one interface with items hidden.
 *
 * WHAT A DOOR IS AND IS NOT. The door decides which interface is DRAWN. It
 * decides nothing about permission. What the office may actually do is decided
 * by `requireAdmin` and `requireSuperAdmin` in the Worker and by row-level
 * security in Postgres. The shared sign-in lets each role land in its own
 * workspace, even when somebody arrives on a bookmark for the other one.
 *
 * This is worth stating because the opposite belief is dangerous: that putting a
 * screen behind a second URL protects it. It does not. It makes the product
 * legible, which is a different and also worthwhile thing.
 *
 * The route identifies the requested workspace. Only the authenticated
 * membership determines whether that workspace can be rendered.
 */

import { canAdminister } from '../../shared/constants.js';
import type { Role } from '../../shared/constants.js';

export type Door = 'teacher' | 'office';

/** The office's URL prefix. One constant, because four files compare against it. */
export const OFFICE_PREFIX = '/office';

/**
 * The address the administration area used to live at.
 *
 * Kept working rather than broken: it is in the owner's bookmarks, in
 * `docs/UX_FLOWS.md`, and in screenshots. `redirectForLegacyAdminPath` maps it
 * one-for-one onto the new prefix.
 */
export const LEGACY_ADMIN_PREFIX = '/admin';

/**
 * A path with its trailing slash removed, so that `/office/` and `/office` are
 * the same address.
 *
 * A browser's address-bar completion, a pasted link and a few mail clients all
 * produce the trailing form. Without this, `/admin/` redirected to `/office/`,
 * which `doorFor` correctly called the office -- and then `OfficeRoutes`
 * compares `route.path === OFFICE_PREFIX` by equality, so the owner's saved
 * bookmark landed on "That address does not match anything in the school
 * office", inside the office, with no tab selected. The redirect exists to
 * protect exactly that bookmark.
 *
 * The root `/` keeps its slash, because it is the whole path.
 */
export function normalisePath(path: string): string {
  return path.length > 1 && path.endsWith('/') ? path.replace(/\/+$/, '') : path;
}

/** Which interface this path belongs to. */
export function doorFor(path: string): Door {
  const clean = normalisePath(path);
  return clean === OFFICE_PREFIX || clean.startsWith(`${OFFICE_PREFIX}/`) ? 'office' : 'teacher';
}

/** Where a door's "home" is. */
export function homeFor(door: Door): string {
  return door === 'office' ? OFFICE_PREFIX : '/';
}

/**
 * The office path a legacy `/admin...` address should become, or null if the
 * path is not a legacy one.
 *
 * A one-for-one prefix swap, deliberately: `/admin/timetable` becomes
 * `/office/timetable` and keeps its query string, so a bookmarked link to one
 * teacher's timetable still opens that teacher's timetable. Mapping the paths to
 * nicer new names would have broken exactly those deep links, which are the only
 * ones anybody troubled to save.
 */
export function redirectForLegacyAdminPath(path: string): string | null {
  const clean = normalisePath(path);
  if (clean !== LEGACY_ADMIN_PREFIX && !clean.startsWith(`${LEGACY_ADMIN_PREFIX}/`)) return null;
  return `${OFFICE_PREFIX}${clean.slice(LEGACY_ADMIN_PREFIX.length)}`;
}

/**
 * Paths that belong to NEITHER door.
 *
 * Class Mode and the two print views are full-screen: no shell, no navigation,
 * no door. They are also the reason this list exists rather than being handled
 * by the door test.
 *
 * THE BUG THIS FIXES, which a review caught before anybody met it. The office
 * does not teach, so an Administrator who lands on a teacher path is redirected
 * to `/office`. `/class/<id>` is a teacher path. So the single most urgent
 * control in the office -- "Open for the substitute", the one used at 8:50am
 * when a teacher telephones in sick -- bounced the principal back to the
 * Teachers list, and a substitute would have walked into class 7 empty-handed
 * while the lesson existed, was published, and was readable to them. The server
 * would have served it: `app_shared_lesson` resolves a published lesson for an
 * administrator. It was purely the order of two branches in App.tsx.
 *
 * Deliberately a short, explicit list of exact shapes. A looser rule -- "any
 * path an administrator asks for" -- would have handed the office the whole
 * teacher app, which is the thing the split exists to prevent.
 */
const DOORLESS_PATHS: readonly RegExp[] = [
  /^\/class\/[^/]+$/,
  /^\/print\/lesson\/[^/]+$/,
  /^\/print\/worksheet\/[^/]+$/,
];

/** A full-screen view that is the same for a teacher and for the office. */
export function isDoorlessPath(path: string): boolean {
  return DOORLESS_PATHS.some((shape) => shape.test(normalisePath(path)));
}

/**
 * Which interface a signed-in person gets, given the door they used.
 *
 * A pure function rather than four conditions inside a component, because these
 * are the cases that decide what a real person sees on a confusing morning, and
 * a branch nobody can test is a branch nobody checked. All four are in
 * tests/unit/door.test.ts.
 *
 * The cases, and why each is what it is:
 *
 *   TEACHER at the office door -> sent to Today.
 *
 *   ADMINISTRATOR or OWNER at the teacher door -> sent to the office.
 *   Both roles use the school office for their signed-in workspace.
 *
 *   Anyone else -> the teacher app, which is the product.
 */
export type Destination =
  | { readonly kind: 'teacher' }
  | { readonly kind: 'office' }
  | { readonly kind: 'doorless' }
  | { readonly kind: 'redirect'; readonly to: string };

/**
 * Takes the PATH, not the door, so that the doorless views can be decided here
 * rather than by whoever remembers to check them in the right order. That
 * ordering was the whole of the bug described above.
 */
export function destinationFor(path: string, role: Role | undefined | null): Destination {
  // First, before any door or role question: these belong to nobody.
  if (isDoorlessPath(path)) return { kind: 'doorless' };

  if (doorFor(path) === 'office') {
    return canAdminister(role) ? { kind: 'office' } : { kind: 'redirect', to: homeFor('teacher') };
  }
  if (canAdminister(role)) return { kind: 'redirect', to: OFFICE_PREFIX };
  return { kind: 'teacher' };
}
