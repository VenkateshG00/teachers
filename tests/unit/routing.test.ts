/**
 * Request dispatch in `worker/index.ts`.
 *
 * The property protected here is that authentication and membership cannot be
 * skipped. `worker/index.ts` resolves the principal itself, before dispatch, so
 * that a route handler has no opportunity to forget. Everything that depends on
 * that — row-level security, the audit trail, every per-workspace filter — is
 * only as good as the order of the steps in this one `fetch`.
 *
 * The order the tests pin down is:
 *
 *   method allowlist -> public router -> database capability -> IP rate limit
 *   -> token verification -> per-user rate limit -> authenticated handler
 *   -> 404 / allow-header reply for anything unmatched
 *
 * and, around all of it, that security headers are applied to every reply and
 * that a thrown error becomes a safe body with the detail left in the log.
 *
 * `worker/auth.js`, `worker/ratelimit.js` and `worker/supabase.js` are mocked:
 * they have their own tests, and here they are the things dispatch must call in
 * the right order. Everything else, including the real routers and the real
 * route tables, runs for real.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ApiError } from '../../shared/errors.js';
import type { Env } from '../../worker/env.js';
import type { Principal } from '../../worker/auth.js';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const WORKSPACE_ID = '22222222-2222-4222-8222-222222222222';

const principal: Principal = {
  user: { userId: USER_ID, email: 'teacher@example.test', token: 'header.payload.signature' },
  membership: { workspaceId: WORKSPACE_ID, role: 'teacher', status: 'active' },
} as unknown as Principal;

/* ------------------------------------------------------------------- the mocks */

const requirePrincipal = vi.fn<(request: Request, env: Env) => Promise<Principal>>();
const authenticate = vi.fn<(...args: unknown[]) => unknown>();
const enforceRateLimit = vi.fn<(...args: unknown[]) => Promise<void>>();
/** Any handler that reaches Supabase in these tests is a handler we did not want. */
const userClient = vi.fn<(...args: unknown[]) => unknown>();

vi.mock('../../worker/auth.js', () => ({
  requirePrincipal: (request: Request, env: Env) => requirePrincipal(request, env),
  authenticate: (...args: unknown[]) => authenticate(...args),
  loadMembership: vi.fn(),
  requireSuperAdmin: vi.fn(),
}));

vi.mock('../../worker/ratelimit.js', () => ({
  enforceRateLimit: (...args: unknown[]) => enforceRateLimit(...args),
  clientIp: (request: Request) => request.headers.get('cf-connecting-ip') ?? 'unknown',
  RATE_LIMITS: {
    api: { limit: 240, windowSeconds: 60 },
    write: { limit: 90, windowSeconds: 60 },
    admin: { limit: 30, windowSeconds: 60 },
    upload: { limit: 12, windowSeconds: 300 },
  },
}));

vi.mock('../../worker/supabase.js', () => ({
  userClient: (...args: unknown[]) => userClient(...args),
  serviceClient: () => {
    throw new Error('serviceClient must not be reached by these tests');
  },
  preMembershipClient: () => {
    throw new Error('preMembershipClient must not be reached by these tests');
  },
}));

const worker = (await import('../../worker/index.js')).default;

/* ----------------------------------------------------------------- the fixtures */

const assetFetch = vi.fn(
  async (_request: Request) => new Response('<!doctype html><title>LessonWell</title>', {
    status: 200,
    headers: { 'content-type': 'text/html' },
  }),
);

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    ASSETS: { fetch: (request: Request) => assetFetch(request) },
    SUPABASE_URL: 'https://project-ref.supabase.co',
    SUPABASE_ANON_KEY: 'anon-key',
    SUPABASE_SERVICE_ROLE_KEY: 'service-key',
    ENVIRONMENT: 'production',
    ...overrides,
  } as unknown as Env;
}

const executionContext = { waitUntil: vi.fn(), passThroughOnException: vi.fn() };

function call(
  method: string,
  path: string,
  init: RequestInit = {},
  env: Env = makeEnv(),
): Promise<Response> {
  const request = new Request(`https://lessonwell.test${path}`, { method, ...init });
  return worker.fetch(
    request,
    env,
    executionContext as unknown as Parameters<typeof worker.fetch>[2],
  );
}

async function errorBody(response: Response): Promise<{ code: string; message: string }> {
  const parsed = await response.json<{ error: { code: string; message: string } }>();
  return parsed.error;
}

beforeEach(() => {
  requirePrincipal.mockReset().mockResolvedValue(principal);
  authenticate.mockReset();
  enforceRateLimit.mockReset().mockResolvedValue(undefined);
  userClient.mockReset();
  assetFetch.mockClear();
  // The dispatcher logs one line per request. Silenced so a failure is readable.
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

/* ------------------------------------------------------------ method allowlist */

describe('method allowlist', () => {
  it('refuses a method the API does not use, and says what is allowed', async () => {
    // PUT, HEAD and OPTIONS are refused before routing. Same-origin requests
    // never preflight, so an OPTIONS handler would exist only for cross-origin
    // callers this API deliberately does not serve.
    for (const method of ['PUT', 'OPTIONS', 'HEAD']) {
      const response = await call(method, '/api/health');
      expect(response.status).toBe(400);
      expect(response.headers.get('allow')).toBe('GET, POST, PATCH, DELETE');
    }
  });

  it('refuses before any routing, authentication or rate limiting happens', async () => {
    // The cheapest possible rejection: an unknown verb must not cost a token
    // verification or a limiter round trip.
    await call('PUT', `/api/lessons/${USER_ID}`);
    expect(requirePrincipal).not.toHaveBeenCalled();
    expect(enforceRateLimit).not.toHaveBeenCalled();
  });
});

/* -------------------------------------------------------------- public routes */

describe('public routes', () => {
  it('serves /api/health without a token', async () => {
    const response = await call('GET', '/api/health');
    expect(response.status).toBe(200);
    expect(requirePrincipal).not.toHaveBeenCalled();
    // A public route must not be rate limited by the authenticated path's
    // limiter either, or an uptime check would eventually be refused.
    expect(enforceRateLimit).not.toHaveBeenCalled();
  });

  it('serves /api/config with the public client configuration only', async () => {
    const env = makeEnv({ VAPID_PUBLIC_KEY: 'public-vapid', VAPID_PRIVATE_KEY: 'PRIVATE-VAPID' });
    const response = await call('GET', '/api/config', {}, env);
    const text = await response.text();

    expect(response.status).toBe(200);
    // Security check 05 in one assertion: the browser receives the Supabase URL,
    // the anon key and the VAPID *public* key, and nothing else from the Worker.
    expect(text).toContain('https://project-ref.supabase.co');
    expect(text).toContain('anon-key');
    expect(text).not.toContain('service-key');
    expect(text).not.toContain('PRIVATE-VAPID');
  });

  it('takes the public router in preference to the authenticated one', async () => {
    const response = await call('GET', '/api/health');
    expect(response.status).toBe(200);
    expect(requirePrincipal).not.toHaveBeenCalled();
  });
});

/* -------------------------------------------------------- unmatched requests */

describe('unmatched requests', () => {
  it('answers 404 for a path no route serves', async () => {
    const response = await call('GET', '/api/does-not-exist');
    expect(response.status).toBe(404);
    expect((await errorBody(response)).code).toBe('not_found');
  });

  it('does not authenticate a request it is going to 404 anyway', async () => {
    // A 404 that costs a signature verification is a free amplifier for anyone
    // scanning for endpoints.
    await call('GET', '/api/does-not-exist');
    expect(requirePrincipal).not.toHaveBeenCalled();
    expect(enforceRateLimit).not.toHaveBeenCalled();
  });

  it('answers with an allow header when the path exists but the method does not', async () => {
    const response = await call('GET', '/api/push/subscribe');
    const allowed = (response.headers.get('allow') ?? '').split(', ').sort();
    expect(allowed).toEqual(['DELETE', 'POST']);
    // Note: the code answered is `invalid_request`, so this is a 400 carrying an
    // `allow` header rather than a 405. There is no method-not-allowed code in
    // the shared vocabulary; the header is what a client needs either way.
    expect(response.status).toBe(400);
    expect(requirePrincipal).not.toHaveBeenCalled();
  });

  it('distinguishes a wrong method from an unknown path', async () => {
    const unknown = await call('DELETE', '/api/not-a-route');
    expect(unknown.status).toBe(404);
    expect(unknown.headers.get('allow')).toBeNull();
  });

  it('does not treat a non-/api path as an API 404', async () => {
    // Deep links are the SPA's own routes and must reach index.html, or a
    // refresh on /planner/2026-01-12 would show a JSON error.
    const response = await call('GET', '/planner/2026-01-12');
    expect(response.status).toBe(200);
    expect(assetFetch).toHaveBeenCalledTimes(1);
  });
});

/* ------------------------------------------------- the authenticated pipeline */

describe('authenticated dispatch', () => {
  it('verifies the session before running the handler', async () => {
    const response = await call('GET', '/api/push/status');
    expect(response.status).toBe(200);
    expect(requirePrincipal).toHaveBeenCalledTimes(1);
  });

  it('rate limits by IP before verifying the token', async () => {
    /*
     * Order, not merely presence.
     *
     * Signature verification and a JWKS fetch cost real work. If the IP limit
     * ran after it, a flood of junk tokens would be amplified into exactly that
     * work — the limiter would be measuring requests it had already paid for.
     */
    await call('GET', '/api/push/status', { headers: { 'cf-connecting-ip': '203.0.113.9' } });

    const ipCall = enforceRateLimit.mock.invocationCallOrder[0];
    const verification = requirePrincipal.mock.invocationCallOrder[0];
    expect(ipCall).toBeLessThan(verification!);
    expect(enforceRateLimit.mock.calls[0]?.[2]).toBe('api');
    expect(enforceRateLimit.mock.calls[0]?.[3]).toBe('ip:203.0.113.9');
  });

  it('then rate limits by user id, which cannot be forged', async () => {
    await call('GET', '/api/push/status');
    // The second bucket is keyed on the verified subject, so a client cannot
    // escape its own limit by varying a header.
    expect(enforceRateLimit.mock.calls[1]?.[3]).toBe(USER_ID);
  });

  it('uses a tighter bucket for writes than for reads', async () => {
    await call('GET', '/api/push/status');
    expect(enforceRateLimit.mock.calls[1]?.[2]).toBe('api');

    enforceRateLimit.mockClear();
    await call('DELETE', '/api/push/subscribe');
    expect(enforceRateLimit.mock.calls[1]?.[2]).toBe('write');
  });

  it('uses the admin bucket for administrative paths', async () => {
    // Invites, suspension and settings changes are the actions worth throttling
    // hardest, and the bucket is chosen from the path rather than by each route.
    enforceRateLimit.mockClear();
    await call('GET', '/api/admin/teachers');
    expect(enforceRateLimit.mock.calls[1]?.[2]).toBe('admin');
  });

  it('stops at the rate limiter without verifying the token', async () => {
    enforceRateLimit.mockRejectedValueOnce(new ApiError('rate_limited'));
    const response = await call('GET', '/api/push/status');

    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe('60');
    expect(requirePrincipal).not.toHaveBeenCalled();
  });

  it('refuses when authentication fails, and does not run the handler', async () => {
    requirePrincipal.mockRejectedValueOnce(new ApiError('unauthenticated'));
    const response = await call('GET', '/api/quotes');

    expect(response.status).toBe(401);
    expect((await errorBody(response)).code).toBe('unauthenticated');
    expect(userClient).not.toHaveBeenCalled();
  });

  it('refuses a suspended account before the handler, not inside it', async () => {
    // Suspension is a membership state, resolved by the dispatcher. A handler
    // that had to check it could forget to.
    requirePrincipal.mockRejectedValueOnce(new ApiError('account_suspended'));
    const response = await call('PATCH', '/api/me');

    expect(response.status).toBe(403);
    expect(userClient).not.toHaveBeenCalled();
  });

  it('passes the matched route parameters through to the query', async () => {
    // End to end through one real route: the id in the path becomes the `id`
    // filter, alongside the workspace taken from the verified membership. The
    // two together are what keeps a guessed id from reaching another teacher's
    // row even before row-level security is consulted.
    const select = vi.fn().mockResolvedValue([]);
    userClient.mockReturnValue({
      select,
      insert: vi.fn().mockResolvedValue([]),
      update: vi.fn().mockResolvedValue([]),
      delete: vi.fn().mockResolvedValue(undefined),
      rpc: vi.fn().mockResolvedValue([]),
    });

    const lessonId = '33333333-3333-4333-8333-333333333333';
    const response = await call('GET', `/api/lessons/${lessonId}`);

    expect(response.status).toBe(404);
    const options = select.mock.calls[0]?.[1] as {
      filters: [string, string, string][];
    };
    expect(options.filters).toEqual(
      expect.arrayContaining([
        ['id', 'eq', lessonId],
        ['workspace_id', 'eq', WORKSPACE_ID],
      ]),
    );
  });

  it('rejects a malformed route parameter before any query is built', async () => {
    // `requireUuid` runs inside the handler, but the effect belongs to dispatch:
    // an id of `../../etc/passwd` is refused without a Supabase client ever
    // being created, so identifier probing costs the attacker a 400 and us
    // nothing.
    const response = await call('GET', '/api/lessons/..%2F..%2Fetc%2Fpasswd');
    expect(response.status).toBe(400);
    expect((await errorBody(response)).code).toBe('invalid_request');
    expect(userClient).not.toHaveBeenCalled();
  });
});

/* ------------------------------------------------------ AI provider options */

describe('AI chat provider options', () => {
  it.each([
    { geminiKey: ' ', enabled: 'true', providers: ['groq'] },
    { geminiKey: 'fixture-gemini-key', enabled: 'true', providers: ['groq', 'gemini'] },
    { geminiKey: 'fixture-gemini-key', enabled: 'false', providers: [] },
  ])('lists configured providers when AI_ENABLED=$enabled', async ({ geminiKey, enabled, providers }) => {
    const response = await call('GET', '/api/ai/chat/options', {}, makeEnv({
      AI_ENABLED: enabled,
      AI_PROVIDER: 'groq',
      GROQ_API_KEY: 'fixture-groq-key',
      GEMINI_API_KEY: geminiKey,
    }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ providers });
    expect(userClient).not.toHaveBeenCalled();
  });
});

/* ------------------------------------------------- degraded configuration */

describe('unconfigured database', () => {
  const unconfigured = makeEnv({ SUPABASE_URL: undefined, SUPABASE_ANON_KEY: undefined });

  it('refuses an authenticated route with feature_not_configured', async () => {
    const response = await call('GET', '/api/quotes', {}, unconfigured);
    expect(response.status).toBe(503);
    expect((await errorBody(response)).code).toBe('feature_not_configured');
    // No token work and no limiter call: there is nothing behind this request to
    // protect, and the limiter itself needs the database.
    expect(requirePrincipal).not.toHaveBeenCalled();
    expect(enforceRateLimit).not.toHaveBeenCalled();
  });

  it('still answers health, so the problem is diagnosable', async () => {
    const response = await call('GET', '/api/health', {}, unconfigured);
    const body = await response.json<{ status: string; configurationProblems: unknown }>();
    expect(body.status).toBe('unconfigured');
    // In production the count is reported, never the variable values.
    expect(typeof body.configurationProblems).toBe('number');
  });
});

/* ----------------------------------------------------------- error containment */

describe('error containment', () => {
  it('maps an ApiError thrown inside a handler to its status and a safe body', async () => {
    userClient.mockImplementation(() => {
      throw new ApiError('conflict', { detail: 'lessons.version 7 != 9 for workspace 2222' });
    });
    const response = await call('GET', '/api/quotes');
    const text = await response.text();

    expect(response.status).toBe(409);
    expect((JSON.parse(text) as { error: { code: string } }).error.code).toBe('conflict');
    // The detail is logged, never sent. It names rows, versions and workspaces.
    expect(text).not.toContain('lessons.version');
    expect(text).not.toContain('2222');
  });

  it('turns an unexpected exception into a 500 that reveals nothing', async () => {
    /*
     * The failure mode this prevents is the ordinary one: a thrown TypeError
     * whose message carries a Supabase URL, a key fragment or a stack with the
     * build path. The client gets a code, a sentence and a request id; the
     * exception goes to the log, where worker/log.ts redacts it.
     */
    userClient.mockImplementation(() => {
      throw new TypeError(
        'fetch failed: https://project-ref.supabase.co/rest/v1/quotes apikey=service-key',
      );
    });
    const response = await call('GET', '/api/quotes');
    const text = await response.text();

    expect(response.status).toBe(500);
    const body = JSON.parse(text) as { error: { code: string; requestId: string } };
    expect(body.error.code).toBe('internal_error');
    expect(body.error.requestId).toMatch(/^[0-9a-f-]{36}$/);
    for (const fragment of ['fetch failed', 'supabase.co', 'service-key', 'apikey', 'rest/v1']) {
      expect(text).not.toContain(fragment);
    }
  });

  it('gives a different request id to each request, so logs correlate one report', async () => {
    userClient.mockImplementation(() => {
      throw new Error('boom');
    });
    const first = await (await call('GET', '/api/quotes')).json<{
      error: { requestId: string };
    }>();
    const second = await (await call('GET', '/api/quotes')).json<{
      error: { requestId: string };
    }>();
    expect(first.error.requestId).not.toBe(second.error.requestId);
  });
});

/* -------------------------------------------------------------- every response */

describe('security headers', () => {
  const required = [
    'content-security-policy',
    'x-content-type-options',
    'referrer-policy',
    'x-frame-options',
  ];

  it('are present on a successful API response', async () => {
    const response = await call('GET', '/api/health');
    for (const header of required) expect(response.headers.get(header)).toBeTruthy();
  });

  it('are present on every error path, including the 500', async () => {
    userClient.mockImplementation(() => {
      throw new Error('boom');
    });
    const responses = [
      await call('GET', '/api/does-not-exist'),
      await call('PUT', '/api/health'),
      await call('GET', '/api/quotes'),
    ];
    for (const response of responses) {
      for (const header of required) expect(response.headers.get(header)).toBeTruthy();
    }
  });

  it('are applied to static assets, which do not otherwise pass through the Worker', async () => {
    /*
     * Static assets are served by the ASSETS binding. `run_worker_first` lists
     * only `/api/*`, so in production the headers on an asset come from the
     * generated `_headers` file — but when a request does reach this handler the
     * same headers are applied here, and an earlier version applied none, which
     * served the HTML with no Content-Security-Policy at all.
     */
    const response = await call('GET', '/index.html');
    expect(response.status).toBe(200);
    for (const header of required) expect(response.headers.get(header)).toBeTruthy();
  });

  it('allows the Supabase origin to be contacted and nothing else unexpected', async () => {
    const response = await call('GET', '/api/health');
    const csp = response.headers.get('content-security-policy') ?? '';
    expect(csp).toContain('https://project-ref.supabase.co');
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
  });
});
