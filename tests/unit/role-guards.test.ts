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
import {
  requireAdmin,
  requirePrivileged,
  requireSuperAdmin,
  scopeToOwner,
} from '../../worker/auth.js';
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

/*
 * MFA on privileged actions.
 *
 * `mfa_required` sat in shared/errors.ts with a user-facing message and NO
 * thrower for the whole life of the project, so the feature read as
 * implemented and was not. These tests pin the rule that replaced it, and in
 * particular the no-lockout half: the hosted project has TOTP enabled and
 * zero factors enrolled, so a guard that simply demanded aal2 would have shut
 * the owner out of their own administration area on deploy.
 */
describe('requirePrivileged', () => {
  const withAal = (aal: string): Principal => {
    const base = principal('super_admin');
    return { ...base, user: { ...base.user, assuranceLevel: aal } };
  };

  /** Stands in for the RPC that reports whether the caller has enrolled. */
  const db = (enrolled: boolean | Error) => ({
    rpc: async <T,>(): Promise<T> => {
      if (enrolled instanceof Error) throw enrolled;
      return enrolled as T;
    },
  });

  it('allows an account that has NOT enrolled MFA', async () => {
    // The whole reason this guard is shaped the way it is. Demanding aal2 here
    // would lock out the only account that could undo the demand.
    await expect(requirePrivileged(withAal('aal1'), db(false))).resolves.toBeUndefined();
  });

  it('refuses an enrolled account that has not used its second factor', async () => {
    await expect(requirePrivileged(withAal('aal1'), db(true))).rejects.toSatisfy(
      (error: unknown) => error instanceof ApiError && error.code === 'mfa_required',
    );
  });

  it('allows an enrolled account that has used its second factor', async () => {
    await expect(requirePrivileged(withAal('aal2'), db(true))).resolves.toBeUndefined();
  });

  it('does not even ask when the session is already aal2', async () => {
    // No subrequest when the answer cannot change the outcome.
    let asked = false;
    await requirePrivileged(withAal('aal2'), {
      rpc: async <T,>(): Promise<T> => {
        asked = true;
        return true as T;
      },
    });
    expect(asked).toBe(false);
  });

  it('allows the action when the enrollment lookup FAILS', async () => {
    /*
     * Deliberate. Refusing a privileged action because a lookup was briefly
     * unavailable would hand the owner a lockout by a different route, which
     * is the failure this whole design is avoiding.
     */
    await expect(
      requirePrivileged(withAal('aal1'), db(new Error('postgrest unavailable'))),
    ).resolves.toBeUndefined();
  });

  it('treats a token with no aal claim as aal1', async () => {
    await expect(requirePrivileged(withAal(''), db(true))).rejects.toSatisfy(
      (error: unknown) => error instanceof ApiError && error.code === 'mfa_required',
    );
  });
});

/*
 * `scopeToOwner` decides, for the four tables that hold a teacher's work,
 * whether a read is owner-scoped or school-wide.
 *
 * It is tested directly because the live workspace has ONE member, so "mine"
 * and "the whole school" return identical rows there and a live check cannot
 * tell the two apart. The database half is covered by the 0028 block in
 * tests/integration/rls.test.ts, which has two real teachers.
 */
describe('scopeToOwner', () => {
  type Filter = [string, string, string | number | boolean | null];
  const OWNER = '11111111-1111-4111-8111-111111111111';

  it('owner-scopes the default read, for every role', () => {
    // The trap this function exists for: before 0028 these routes had NO owner
    // filter, so widening the policy would have put forty teachers' rows into
    // the owner's own Syllabus and Review.
    for (const role of ['teacher', 'admin', 'super_admin'] as const) {
      const filters: Filter[] = [];
      scopeToOwner(principal(role), 'mine', filters);
      expect(filters, role).toEqual([['owner_id', 'eq', OWNER]]);
    }
  });

  it('owner-scopes anything that is not exactly "all"', () => {
    for (const scope of ['mine', 'shared', '', 'ALL', 'everything']) {
      const filters: Filter[] = [];
      scopeToOwner(principal('super_admin'), scope, filters);
      expect(filters, scope).toHaveLength(1);
    }
  });

  it('lets the SUPER ADMIN read the whole school with scope=all', () => {
    const filters: Filter[] = [];
    scopeToOwner(principal('super_admin'), 'all', filters);
    expect(filters).toEqual([]);
  });

  it('REFUSES an ordinary administrator asking for the whole school', () => {
    /*
     * The office runs the timetable, invitations and settings; a teacher's work
     * is the owner's. Refused rather than quietly narrowed, so an
     * administrator is told they may not have it instead of being handed their
     * own rows and left believing that is the school.
     */
    const filters: Filter[] = [];
    expect(() => scopeToOwner(principal('admin'), 'all', filters)).toThrow(ApiError);
    try {
      scopeToOwner(principal('admin'), 'all', []);
    } catch (error) {
      expect((error as ApiError).code).toBe('forbidden');
    }
  });

  it('refuses a teacher asking for the whole school', () => {
    expect(() => scopeToOwner(principal('teacher'), 'all', [])).toThrow(ApiError);
  });

  it('appends rather than replacing, so existing filters survive', () => {
    const filters: Filter[] = [['workspace_id', 'eq', 'w']];
    scopeToOwner(principal('teacher'), 'mine', filters);
    expect(filters).toHaveLength(2);
    expect(filters[0]).toEqual(['workspace_id', 'eq', 'w']);
  });
});
