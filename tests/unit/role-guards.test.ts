/**
 * The authorisation guards behind the three-role separation.
 *
 * These exist because an audit of migration 0014 found that the three `if`s
 * carrying the whole API-layer separation had NO coverage, and that two of them
 * have no database backstop at all:
 *
 *   - inviting an administrator goes through the service-role client, so RLS
 *     cannot help and `requireSuperAdmin` on that branch is the only thing
 *     stopping an administrator appointing a colleague;
 *   - changing a non-teacher's status likewise.
 *
 * A reordering or a refactor that drops either `if` is an immediate appointment
 * hole with nothing behind it. So the predicates are tested directly, and the
 * role catalogue is tested for the invariants the routes rely on.
 */

import { describe, expect, it } from 'vitest';
import { requireAdmin, requireSuperAdmin } from '../../worker/auth.js';
import type { Principal } from '../../worker/auth.js';
import { ApiError } from '../../shared/errors.js';
import {
  INVITABLE_ROLES,
  ROLES,
  ROLE_DESCRIPTIONS,
  ROLE_LABELS,
  canAdminister,
} from '../../shared/constants.js';
import type { Role } from '../../shared/constants.js';

function principal(role: Role, status = 'active'): Principal {
  return {
    user: {
      userId: '11111111-1111-4111-8111-111111111111',
      email: 'someone@example.test',
      token: 'header.payload.signature',
    },
    membership: {
      workspaceId: '22222222-2222-4222-8222-222222222222',
      role,
      status,
    },
    isSuperAdmin: role === 'super_admin',
    isAdmin: role === 'super_admin' || role === 'admin',
  } as unknown as Principal;
}

describe('requireSuperAdmin — the owner only', () => {
  it('admits the owner', () => {
    expect(() => requireSuperAdmin(principal('super_admin'))).not.toThrow();
  });

  it('REFUSES an administrator', () => {
    /*
     * The line that keeps the separation meaningful. If an administrator passed
     * here they could appoint another administrator, or themselves, and the
     * distinction between owner and office staff would last one request.
     */
    expect(() => requireSuperAdmin(principal('admin'))).toThrow(ApiError);
  });

  it('refuses a teacher', () => {
    expect(() => requireSuperAdmin(principal('teacher'))).toThrow(ApiError);
  });

  it('refuses with forbidden, not unauthenticated', () => {
    // The caller IS authenticated; they simply may not. A 401 would send the
    // client into a sign-in loop that could never succeed.
    try {
      requireSuperAdmin(principal('teacher'));
      throw new Error('should have thrown');
    } catch (error) {
      expect((error as ApiError).code).toBe('forbidden');
    }
  });
});

describe('requireAdmin — the owner or an administrator', () => {
  it('admits the owner', () => {
    expect(() => requireAdmin(principal('super_admin'))).not.toThrow();
  });

  it('admits an administrator', () => {
    expect(() => requireAdmin(principal('admin'))).not.toThrow();
  });

  it('REFUSES a teacher', () => {
    expect(() => requireAdmin(principal('teacher'))).toThrow(ApiError);
  });
});

describe('the role catalogue the routes depend on', () => {
  it('cannot be used to invite an owner', () => {
    /*
     * There is one owner, created out-of-band by
     * scripts/bootstrap-super-admin.mjs. No endpoint in the deployed
     * application may mint another, and `InviteTeacherSchema` is bounded by
     * this list.
     */
    expect(INVITABLE_ROLES).not.toContain('super_admin');
    expect([...INVITABLE_ROLES].sort()).toEqual(['admin', 'teacher']);
  });

  it('has a label and a description for every role', () => {
    // A missing entry is how an administrator came to be labelled "Teacher":
    // the code fell back to a two-way check instead.
    for (const role of ROLES) {
      expect(ROLE_LABELS[role]).toBeTruthy();
      expect(ROLE_DESCRIPTIONS[role]).toBeTruthy();
    }
  });

  it('labels an administrator as an administrator, not a teacher', () => {
    expect(ROLE_LABELS.admin).not.toBe(ROLE_LABELS.teacher);
    expect(ROLE_LABELS.admin.toLowerCase()).not.toContain('teacher');
  });
});

describe('canAdminister — what the interface offers', () => {
  it('is true for the owner and an administrator', () => {
    expect(canAdminister('super_admin')).toBe(true);
    expect(canAdminister('admin')).toBe(true);
  });

  it('is false for a teacher', () => {
    expect(canAdminister('teacher')).toBe(false);
  });

  it('fails closed on a missing role', () => {
    // A session still loading must not flash the administration area.
    expect(canAdminister(undefined)).toBe(false);
    expect(canAdminister(null)).toBe(false);
  });

  it('agrees with requireAdmin for every role', () => {
    /*
     * The interface and the server must not disagree. If `canAdminister` were
     * wider, a teacher would be shown a screen whose every request fails; if it
     * were narrower, an administrator would be locked out of their own job --
     * which is what happened in three places when a third role was added.
     */
    for (const role of ROLES) {
      let serverAllows = true;
      try {
        requireAdmin(principal(role));
      } catch {
        serverAllows = false;
      }
      expect(canAdminister(role)).toBe(serverAllows);
    }
  });
});
