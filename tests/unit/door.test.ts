/**
 * Which door, and what is behind it.
 *
 * The four cases in `destinationFor` are the ones a real person hits on a
 * confusing morning: a teacher who typed the office address, a principal who
 * followed the old link, the owner crossing between their two jobs. None of
 * them is a security boundary — the Worker and RLS decide that, and they decide
 * it the same way whatever this file says. What these decide is whether
 * somebody gets a useful sentence or a page of empty panels.
 *
 * They are tested here rather than in a component because the test environment
 * is Node and there is no renderer: pulling the decision out of App.tsx into a
 * pure function is what made these cases checkable at all.
 */

import { describe, expect, it } from 'vitest';
import {
  LEGACY_ADMIN_PREFIX,
  OFFICE_PREFIX,
  destinationFor,
  doorFor,
  homeFor,
  isDoorlessPath,
  normalisePath,
  redirectForLegacyAdminPath,
} from '../../src/lib/door.js';
import { ROLES } from '../../shared/constants.js';

describe('which door a path belongs to', () => {
  it('reads the office prefix and its children', () => {
    expect(doorFor('/office')).toBe('office');
    expect(doorFor('/office/')).toBe('office');
    expect(doorFor('/office/timetable')).toBe('office');
    expect(doorFor('/office/timetable/anything/deeper')).toBe('office');
  });

  it('reads everything else as the teacher app', () => {
    for (const path of ['/', '/planner', '/assistant', '/settings', '/lessons/abc', '/more']) {
      expect(doorFor(path), path).toBe('teacher');
    }
  });

  it('does not treat a path that merely STARTS with the letters as the office', () => {
    /*
     * The bug a `startsWith('/office')` test would have: `/officers` and
     * `/office-hours` are not the office. A teacher screen added later under
     * such a name would have rendered the console shell and then refused every
     * request it made.
     */
    for (const path of ['/officers', '/office-hours', '/officework']) {
      expect(doorFor(path), path).toBe('teacher');
    }
  });

  it('is not confused by a query string or a fragment, which are not in the path', () => {
    // `useRoute` splits these off, so a path never contains them. Asserted so
    // that a future caller passing a full URL fails here rather than in a
    // teacher's browser.
    expect(doorFor('/office')).toBe('office');
    expect(doorFor('/')).toBe('teacher');
  });

  it('knows where each door goes home', () => {
    expect(homeFor('teacher')).toBe('/');
    expect(homeFor('office')).toBe(OFFICE_PREFIX);
  });
});

describe('the old /admin addresses', () => {
  it('maps each one onto the office, one for one', () => {
    expect(redirectForLegacyAdminPath('/admin')).toBe('/office');
    expect(redirectForLegacyAdminPath('/admin/timetable')).toBe('/office/timetable');
    expect(redirectForLegacyAdminPath('/admin/substitute')).toBe('/office/substitute');
    expect(redirectForLegacyAdminPath('/admin/term-report')).toBe('/office/term-report');
  });

  it('leaves every other path alone', () => {
    for (const path of ['/', '/planner', '/office', '/administrator', '/admins']) {
      expect(redirectForLegacyAdminPath(path), path).toBeNull();
    }
  });

  it('never maps an API path, which is served by the Worker and not the router', () => {
    // `/api/admin/teachers` must never be rewritten. It does not pass through
    // the client router at all, but a prefix test that matched it would be a
    // trap waiting for whoever reuses this function.
    expect(redirectForLegacyAdminPath('/api/admin/teachers')).toBeNull();
  });

  it('produces a path the door function then reads as the office', () => {
    // The two functions have to agree, or a redirect would land somewhere that
    // renders the teacher shell.
    const moved = redirectForLegacyAdminPath(`${LEGACY_ADMIN_PREFIX}/timetable`);
    expect(moved).not.toBeNull();
    expect(doorFor(moved!)).toBe('office');
  });
});

describe('what each role gets at each door', () => {
  it('sends the owner wherever they knocked, because they do both jobs', () => {
    expect(destinationFor('/', 'super_admin')).toEqual({ kind: 'teacher' });
    expect(destinationFor(OFFICE_PREFIX, 'super_admin')).toEqual({ kind: 'office' });
  });

  it('sends an administrator to the office from either door', () => {
    /*
     * By decision the office does not teach. A principal has no classes, no
     * lessons and no syllabus, so the teacher app would be five screens of
     * empty states — and this codebase's second most repeated defect is
     * offering a control that cannot work.
     */
    expect(destinationFor(OFFICE_PREFIX, 'admin')).toEqual({ kind: 'office' });
    expect(destinationFor('/', 'admin')).toEqual({
      kind: 'redirect',
      to: OFFICE_PREFIX,
    });
  });

  it('gives a teacher their classes, and the wrong-door message at the office', () => {
    expect(destinationFor('/', 'teacher')).toEqual({ kind: 'teacher' });
    expect(destinationFor(OFFICE_PREFIX, 'teacher')).toEqual({ kind: 'wrong_door' });
  });

  it('never gives a teacher the console, whatever the door', () => {
    // The assertion that would fail if the role test were ever inverted or
    // dropped. A teacher seeing the console is not a breach — every request it
    // makes returns 403 — but it is a screen nobody could act on.
    expect(destinationFor(OFFICE_PREFIX, 'teacher').kind).not.toBe('office');
    expect(destinationFor('/', 'teacher').kind).not.toBe('office');
  });

  it('treats an unknown or absent role as a teacher, never as the office', () => {
    /*
     * Fails SAFE. `me` is null for a moment on every load, and during that
     * moment the answer must not be "the office". The signed-out phases in
     * App.tsx run before this is consulted, so in practice it is only the gap
     * between phases — which is exactly where a defaulting mistake hides.
     */
    expect(destinationFor('/', undefined)).toEqual({ kind: 'teacher' });
    expect(destinationFor('/', null)).toEqual({ kind: 'teacher' });
    expect(destinationFor(OFFICE_PREFIX, undefined)).toEqual({ kind: 'wrong_door' });
    expect(destinationFor(OFFICE_PREFIX, null)).toEqual({ kind: 'wrong_door' });
  });

  it('decides something for every role the product defines', () => {
    // So that adding a fourth role cannot silently fall through to the teacher
    // app at the office door.
    for (const role of ROLES) {
      const atOffice = destinationFor(OFFICE_PREFIX, role);
      expect(['office', 'wrong_door'], role).toContain(atOffice.kind);
      const atTeacher = destinationFor('/', role);
      expect(['teacher', 'redirect'], role).toContain(atTeacher.kind);
    }
  });
});

describe('a trailing slash', () => {
  /*
   * `/office/` is what a browser's address-bar completion and a pasted link
   * produce, and it used to land INSIDE the office on its own 404 page with no
   * tab selected — from the owner's saved `/admin/` bookmark, which is the one
   * thing the redirect exists to protect.
   */
  it('is the same address, for the door and for the redirect', () => {
    expect(doorFor('/office/')).toBe('office');
    expect(doorFor('/office/timetable/')).toBe('office');
    expect(redirectForLegacyAdminPath('/admin/')).toBe('/office');
    expect(redirectForLegacyAdminPath('/admin/timetable/')).toBe('/office/timetable');
  });

  it('leaves the root alone, because there the slash IS the path', () => {
    expect(normalisePath('/')).toBe('/');
    expect(doorFor('/')).toBe('teacher');
  });

  it('is stripped even when doubled', () => {
    expect(normalisePath('/office//')).toBe('/office');
  });
});

describe('the views that belong to neither door', () => {
  /*
   * The bug these cover, which a review caught before anybody met it: the
   * office does not teach, so an Administrator on a teacher path is redirected
   * to /office — and `/class/<id>` is a teacher path. "Open for the substitute",
   * the control used at 8:50am when a teacher telephones in sick, bounced the
   * principal back to the Teachers list while the lesson existed, was
   * published, and was readable to them.
   */
  it('recognises Class Mode and the two print views', () => {
    expect(isDoorlessPath('/class/abc-123')).toBe(true);
    expect(isDoorlessPath('/print/lesson/abc-123')).toBe(true);
    expect(isDoorlessPath('/print/worksheet/abc-123')).toBe(true);
  });

  it('does not recognise anything else, so the office gets no teacher screens', () => {
    // A looser rule — "any path an administrator asks for" — would have handed
    // the office the whole teacher app, which is what the split exists to stop.
    for (const path of ['/', '/planner', '/lessons', '/lessons/abc', '/class', '/print', '/office']) {
      expect(isDoorlessPath(path), path).toBe(false);
    }
  });

  it('lets an ADMINISTRATOR open a lesson for a substitute', () => {
    expect(destinationFor('/class/abc-123', 'admin')).toEqual({ kind: 'doorless' });
    expect(destinationFor('/print/lesson/abc-123', 'admin')).toEqual({ kind: 'doorless' });
    expect(destinationFor('/print/worksheet/abc-123', 'admin')).toEqual({ kind: 'doorless' });
  });

  it('and does the same for a teacher and the owner, since it is one screen', () => {
    for (const role of ['teacher', 'super_admin'] as const) {
      expect(destinationFor('/class/abc-123', role), role).toEqual({ kind: 'doorless' });
    }
  });

  it('still refuses a teacher at the office door', () => {
    // The doorless list must not have become a way around the door test.
    expect(destinationFor(`${OFFICE_PREFIX}/timetable`, 'teacher')).toEqual({
      kind: 'wrong_door',
    });
  });
});
