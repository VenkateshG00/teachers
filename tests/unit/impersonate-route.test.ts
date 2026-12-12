/**
 * `POST /api/admin/teachers/:id/impersonate`, asserted against the requests
 * it sends — the same style as reminders-routes.test.ts, and for the same
 * reason: nothing else here drives a Worker route directly. The RLS half of
 * "only a teacher, only active, never yourself" is not this file's job; this
 * file's job is the gating this route adds on top: Super Admin, MFA, and the
 * shape of the magic-link exchange.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../shared/errors.js';
import { Router, errorResponse } from '../../worker/http.js';
import { registerAdminRoutes } from '../../worker/routes/admin.js';
import type { AuthedContext } from '../../worker/context.js';
import type { Principal } from '../../worker/auth.js';

const TEACHER_ID = '33333333-3333-4333-8333-333333333333';
const MEMBERSHIP_ID = '44444444-4444-4444-4444-444444444444';
const ADMIN_ID = '11111111-1111-4111-8111-111111111111';

interface Sent {
  method: string;
  url: URL;
  body: unknown;
}

function principal(overrides: Partial<Principal> = {}): Principal {
  return {
    user: { userId: ADMIN_ID, email: 'owner@school.example', token: 't', expiresAt: 0, assuranceLevel: 'aal1' },
    membership: { workspaceId: 'ws', role: 'super_admin', status: 'active' },
    isSuperAdmin: true,
    isAdmin: true,
    ...overrides,
  };
}

async function call(
  id: string,
  caller: Principal,
  answer: (sent: Sent) => Response | undefined,
): Promise<{ status: number; body: Record<string, unknown> | null; sent: Sent[] }> {
  const sent: Sent[] = [];
  vi.stubGlobal('fetch', async (input: string | URL, init: RequestInit = {}) => {
    const one: Sent = {
      method: init.method ?? 'GET',
      url: new URL(String(input)),
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
    };
    sent.push(one);
    return answer(one) ?? new Response('[]', { headers: { 'content-type': 'application/json' } });
  });

  const router = new Router<AuthedContext>();
  registerAdminRoutes(router);
  const url = new URL(`https://school.example.test/api/admin/teachers/${id}/impersonate`);
  const ctx = {
    request: new Request(url, { method: 'POST' }),
    url,
    env: {
      SUPABASE_URL: 'https://project.supabase.test',
      SUPABASE_ANON_KEY: 'anon',
      SUPABASE_SERVICE_ROLE_KEY: 'service',
    },
    config: {},
    log: { warn: () => {}, error: () => {}, exception: () => {} },
    principal: caller,
  } as unknown as AuthedContext;

  const match = router.match('POST', url.pathname)!;
  try {
    const response = await match.handler(ctx, match.params);
    const body =
      response.status === 204 ? null : await response.json<Record<string, unknown>>();
    return { status: response.status, body, sent };
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    return { status: errorResponse(error, 'test').status, body: null, sent };
  }
}

const membershipRow = (overrides: Record<string, unknown> = {}) => ({
  id: MEMBERSHIP_ID,
  user_id: TEACHER_ID,
  role: 'teacher',
  status: 'active',
  ...overrides,
});

/** The three downstream calls a successful run needs answered. */
function happyPath(sent: Sent) {
  if (sent.url.pathname === '/rest/v1/memberships') {
    return new Response(JSON.stringify([membershipRow()]));
  }
  if (sent.url.pathname.endsWith('/rpc/app_caller_has_mfa')) {
    return new Response(JSON.stringify(false));
  }
  if (sent.url.pathname === `/auth/v1/admin/users/${TEACHER_ID}`) {
    return new Response(JSON.stringify({ email: 'ravi@school.example' }));
  }
  if (sent.url.pathname === '/auth/v1/admin/generate_link') {
    return new Response(JSON.stringify({ hashed_token: 'a-real-looking-hash' }));
  }
  if (sent.url.pathname === '/rest/v1/profiles') {
    return new Response(JSON.stringify([{ display_name: 'Ravi' }]));
  }
  return undefined;
}

afterEach(() => vi.unstubAllGlobals());

describe('gating', () => {
  it('refuses an administrator who is not the owner', async () => {
    const { status, sent } = await call(
      TEACHER_ID,
      principal({ isSuperAdmin: false, membership: { workspaceId: 'ws', role: 'admin', status: 'active' } }),
      happyPath,
    );
    expect(status).toBe(403);
    expect(sent).toEqual([]); // refused before any request went anywhere
  });

  it('refuses the owner’s own account', async () => {
    const { status, sent } = await call(ADMIN_ID, principal(), happyPath);
    expect(status).toBe(400);
    expect(sent).toEqual([]);
  });

  it('refuses a colleague who is not a teacher', async () => {
    const { status } = await call(TEACHER_ID, principal(), (sent) =>
      sent.url.pathname === '/rest/v1/memberships'
        ? new Response(JSON.stringify([membershipRow({ role: 'admin' })]))
        : happyPath(sent),
    );
    expect(status).toBe(403);
  });

  it('refuses a suspended teacher', async () => {
    const { status } = await call(TEACHER_ID, principal(), (sent) =>
      sent.url.pathname === '/rest/v1/memberships'
        ? new Response(JSON.stringify([membershipRow({ status: 'suspended' })]))
        : happyPath(sent),
    );
    expect(status).toBe(404);
  });

  it('refuses an unknown id', async () => {
    const { status } = await call(TEACHER_ID, principal(), (sent) =>
      sent.url.pathname === '/rest/v1/memberships' ? new Response('[]') : happyPath(sent),
    );
    expect(status).toBe(404);
  });

  it('demands the second factor for an account that has enrolled one, same as appointing an administrator', async () => {
    const { status, sent } = await call(TEACHER_ID, principal(), (sent) =>
      sent.url.pathname.endsWith('/rpc/app_caller_has_mfa')
        ? new Response(JSON.stringify(true))
        : happyPath(sent),
    );
    expect(status).toBe(403); // mfa_required maps to 403 via errorResponse
    expect(sent.some((s) => s.url.pathname === '/auth/v1/admin/generate_link')).toBe(false);
  });

  it('skips the MFA check when the session already used it', async () => {
    const { status, sent } = await call(
      TEACHER_ID,
      principal({
        user: { userId: ADMIN_ID, email: null, token: 't', expiresAt: 0, assuranceLevel: 'aal2' },
      }),
      happyPath,
    );
    expect(status).toBe(200);
    expect(sent.some((s) => s.url.pathname.endsWith('/rpc/app_caller_has_mfa'))).toBe(false);
  });
});

describe('the magic-link exchange', () => {
  it('asks for one by email, resolved from auth.users rather than the membership row', async () => {
    const { sent } = await call(TEACHER_ID, principal(), happyPath);
    const generate = sent.find((s) => s.url.pathname === '/auth/v1/admin/generate_link')!;
    expect(generate.body).toEqual({ type: 'magiclink', email: 'ravi@school.example' });
  });

  it('returns the hashed token and the teacher’s display name, never the admin link itself', async () => {
    const { status, body } = await call(TEACHER_ID, principal(), happyPath);
    expect(status).toBe(200);
    expect(body).toEqual({
      tokenHash: 'a-real-looking-hash',
      email: 'ravi@school.example',
      teacher: { userId: TEACHER_ID, displayName: 'Ravi' },
    });
  });

  it('writes an audit event naming the administrator, the membership, and nothing else', async () => {
    const { sent } = await call(TEACHER_ID, principal(), happyPath);
    const audit = sent.find((s) => s.url.pathname === '/rest/v1/audit_events')!;
    expect(audit.body).toMatchObject({
      action: 'teacher.impersonate_start',
      target_type: 'membership',
      target_id: MEMBERSHIP_ID,
      actor_id: ADMIN_ID,
    });
  });

  it('fails the whole request if the email cannot be resolved, rather than impersonating nobody', async () => {
    const { status, sent } = await call(TEACHER_ID, principal(), (sent) =>
      sent.url.pathname === `/auth/v1/admin/users/${TEACHER_ID}`
        ? new Response('not found', { status: 404 })
        : happyPath(sent),
    );
    expect(status).toBe(500); // internal_error
    expect(sent.some((s) => s.url.pathname === '/auth/v1/admin/generate_link')).toBe(false);
  });

  it('fails if GoTrue cannot issue a link', async () => {
    const { status } = await call(TEACHER_ID, principal(), (sent) =>
      sent.url.pathname === '/auth/v1/admin/generate_link'
        ? new Response('down', { status: 500 })
        : happyPath(sent),
    );
    expect(status).toBe(503); // upstream_unavailable
  });
});
