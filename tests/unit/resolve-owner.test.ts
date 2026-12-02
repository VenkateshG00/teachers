/**
 * `resolveOwner` — the one place in this codebase where a person is taken from
 * a request body.
 *
 * Everything else derives `owner_id` from the authenticated session, by rule.
 * The office entering the school timetable is the single documented exception:
 * it must create a period under the TEACHER who teaches it, because a row owned
 * by the office is invisible to her (`owner_id = auth.uid()` in RLS) and her
 * planner would show a period whose class cannot be resolved.
 *
 * It had NO test, which is why these exist. Five HIGH findings in the timetable
 * feature were all variations on getting ownership wrong, and this function is
 * where that decision is made for every one of them.
 */

import { describe, expect, it } from 'vitest';
import { resolveOwner } from '../../worker/routes/schedule.js';
import { ApiError } from '../../shared/errors.js';
import type { AuthedContext } from '../../worker/context.js';
import type { Role } from '../../shared/constants.js';

const CALLER = '11111111-1111-4111-8111-111111111111';
const TEACHER = '33333333-3333-4333-8333-333333333333';

function ctx(role: Role, userId = CALLER): AuthedContext {
  return {
    principal: {
      user: { userId, email: 'someone@example.test', token: 'a.b.c', expiresAt: 0, assuranceLevel: 'aal1' },
      membership: { workspaceId: '22222222-2222-4222-8222-222222222222', role, status: 'active' },
      isSuperAdmin: role === 'super_admin',
      isAdmin: role === 'super_admin' || role === 'admin',
    },
  } as unknown as AuthedContext;
}

describe('resolveOwner', () => {
  it('returns the caller when no teacher is named', () => {
    expect(resolveOwner(ctx('teacher'), null)).toBe(CALLER);
    expect(resolveOwner(ctx('teacher'), undefined)).toBe(CALLER);
    expect(resolveOwner(ctx('teacher'), '')).toBe(CALLER);
  });

  it('returns the caller when a teacher names THEMSELVES', () => {
    // The screen sends `teacherId` unconditionally rather than branching, so
    // this is the ordinary case for an administrator editing their own week.
    expect(resolveOwner(ctx('teacher'), CALLER)).toBe(CALLER);
  });

  it('lets an administrator act for somebody else', () => {
    expect(resolveOwner(ctx('admin'), TEACHER)).toBe(TEACHER);
  });

  it('lets the owner act for somebody else', () => {
    expect(resolveOwner(ctx('super_admin'), TEACHER)).toBe(TEACHER);
  });

  it('REFUSES a teacher naming somebody else', () => {
    /*
     * The whole point. Without this a teacher could create a lesson, a class
     * or a period owned by a colleague -- or, read the other way, write into
     * a colleague's timetable.
     */
    expect(() => resolveOwner(ctx('teacher'), TEACHER)).toThrow(ApiError);
    try {
      resolveOwner(ctx('teacher'), TEACHER);
    } catch (error) {
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).code).toBe('forbidden');
    }
  });

  it('refuses a suspended administrator', () => {
    // Authentication already rejects a suspended session, but the guard does
    // not depend on that happening first.
    const suspended = {
      ...ctx('admin'),
      principal: { ...ctx('admin').principal, isAdmin: false },
    } as unknown as AuthedContext;
    expect(() => resolveOwner(suspended, TEACHER)).toThrow(ApiError);
  });
});
