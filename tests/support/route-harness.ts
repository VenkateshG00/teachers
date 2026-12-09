/**
 * A harness for testing route handlers by the QUERY they build.
 *
 * Why this exists. The access model is tested at the database (PGlite + real
 * RLS, tests/integration/rls.test.ts), and the guards are tested as functions
 * (tests/unit/role-guards.test.ts, tests/unit/resolve-owner.test.ts). Between
 * those two sits the layer that decides WHICH QUERY to send, and that layer has
 * never been executed by a test. Every recurring defect in this codebase lives
 * exactly there: a policy widened, the query above it did not, and the screen
 * filled with another teacher's rows.
 *
 * The approach follows from how the Worker talks to Supabase. `worker/supabase.ts`
 * builds a PostgREST URL and calls `fetch`; there is no client object to spy on
 * and no SQL to inspect. So the honest seam is `fetch` itself: stub it, dispatch
 * a real Request through the real Router into the real handler, and assert the
 * REQUEST that came out — the table, the `select`, every filter, `order`,
 * `limit`, `offset`, and for a write the JSON body.
 *
 * What is real here: the Router, `parseQuery` and the Zod request schemas,
 * `scopeToOwner`, `resolveOwner`, `userClient`, `buildUrl` and its filter
 * encoding, and the ApiError-to-response mapping. What is faked: the JWT
 * verification and membership lookup (a Principal is constructed directly), the
 * rate limiter, and PostgREST's answers.
 */

import { ApiError } from '../../shared/errors.js';
import { Router, errorResponse } from '../../worker/http.js';
import { registerMeRoutes } from '../../worker/routes/core.js';
import { registerCurriculumRoutes } from '../../worker/routes/curriculum.js';
import { registerScheduleRoutes } from '../../worker/routes/schedule.js';
import { registerLessonRoutes } from '../../worker/routes/lessons.js';
import { registerQuizRoutes } from '../../worker/routes/quizzes.js';
import { registerWorkRoutes } from '../../worker/routes/work.js';
import { registerResourceRoutes } from '../../worker/routes/resources.js';
import type { Role } from '../../shared/constants.js';
import type { AuthedContext } from '../../worker/context.js';
import type { Env } from '../../worker/env.js';
import type { Logger } from '../../worker/log.js';
import type { Principal } from '../../worker/auth.js';

/** Stable ids, so a failing assertion names something recognisable. */
export const IDS = {
  caller: '11111111-1111-4111-8111-111111111111',
  workspace: '22222222-2222-4222-8222-222222222222',
  teacher: '33333333-3333-4333-8333-333333333333',
  subject: '44444444-4444-4444-8444-444444444444',
  classRow: '55555555-5555-4555-8555-555555555555',
  term: '66666666-6666-4666-8666-666666666666',
  task: '77777777-7777-4777-8777-777777777777',
} as const;

const SUPABASE_URL = 'https://project.supabase.test';

/**
 * Only the authenticated routers that read or write teacher content. The AI,
 * admin, Diksha and import modules are left out deliberately: they reach for
 * provider keys and the service role at import time in ways that would make a
 * scoping test depend on configuration it is not about.
 */
function authedRouter(): Router<AuthedContext> {
  const router = new Router<AuthedContext>();
  registerMeRoutes(router);
  registerCurriculumRoutes(router);
  registerScheduleRoutes(router);
  registerLessonRoutes(router);
  registerQuizRoutes(router);
  registerWorkRoutes(router);
  registerResourceRoutes(router);
  return router;
}

/** One outgoing request the handler made, decoded into the parts worth asserting. */
export interface Capture {
  readonly method: string;
  readonly url: URL;
  /** The PostgREST table, or '' when the call was not a table call. */
  readonly table: string;
  /** The Postgres function name for an rpc call, else null. */
  readonly rpc: string | null;
  readonly select: string | null;
  readonly order: string | null;
  /** As SENT — a string, so an absent limit is distinguishable from 0. */
  readonly limit: string | null;
  readonly offset: string | null;
  /**
   * Every query parameter that is not `select`/`order`/`limit`/`offset`, in the
   * order the handler appended it. A list of PAIRS and not a map, because
   * `buildUrl` uses `append`: two filters on one column are both present, and a
   * map would silently drop one — which is the shape of the bug where a
   * caller-supplied owner filter displaces the real one.
   */
  readonly filters: readonly (readonly [string, string])[];
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
}

const RESERVED = new Set(['select', 'order', 'limit', 'offset']);

/** Values sent for one column, e.g. `['eq.1111…']`. Empty when absent. */
export function filterValues(capture: Capture, column: string): string[] {
  return capture.filters.filter(([key]) => key === column).map(([, value]) => value);
}

/** The single value sent for one column. Fails loudly on 0 or 2+. */
export function filterValue(capture: Capture, column: string): string {
  const values = filterValues(capture, column);
  if (values.length !== 1) {
    throw new Error(
      `expected exactly one \`${column}\` filter, got ${values.length}: ${JSON.stringify(capture.filters)}`,
    );
  }
  return values[0]!;
}

/** What the stub should answer. `rows` is serialised as PostgREST would. */
export interface Reply {
  readonly status?: number;
  readonly rows?: unknown;
}

export interface RouteCall {
  readonly status: number;
  readonly response: Response;
  readonly json: unknown;
  readonly calls: readonly Capture[];
  /** The one call to a table, failing loudly if the handler made several. */
  one(table: string): Capture;
}

export interface CallOptions {
  readonly method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  readonly env?: Partial<Env>;
  /** Path with query string, as a client would send it. */
  readonly path: string;
  readonly role?: Role;
  readonly userId?: string;
  /** Sent as a JSON body. Absent means no body and no content-type. */
  readonly body?: unknown;
  /** Canned PostgREST answers, consulted per outgoing call. */
  readonly reply?: (capture: Capture) => Reply | undefined;
}

export function principalFor(role: Role, userId: string = IDS.caller): Principal {
  return {
    user: {
      userId,
      email: 'someone@example.test',
      // Forwarded to PostgREST by `userClient` so RLS evaluates as this user.
      token: 'header.payload.signature',
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      assuranceLevel: 'aal1',
    },
    membership: { workspaceId: IDS.workspace, role, status: 'active' },
    isSuperAdmin: role === 'super_admin',
    // Mirrors requirePrincipal: the owner is also an administrator.
    isAdmin: role === 'super_admin' || role === 'admin',
  } as unknown as Principal;
}

function silentLogger(): Logger {
  const noop = (): void => {};
  return { debug: noop, info: noop, warn: noop, error: noop, exception: noop };
}

function testEnv(): Env {
  return {
    SUPABASE_URL,
    SUPABASE_ANON_KEY: 'anon-key',
    SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
    SCHOOL_TIMEZONE: 'Asia/Kolkata',
    ENVIRONMENT: 'development',
    AI_ENABLED: 'false',
  } as unknown as Env;
}

function decode(request: Request, bodyText: string): Capture {
  const url = new URL(request.url);
  const rest = url.pathname.startsWith('/rest/v1/') ? url.pathname.slice('/rest/v1/'.length) : '';
  const isRpc = rest.startsWith('rpc/');

  const filters: [string, string][] = [];
  for (const [key, value] of url.searchParams) {
    if (!RESERVED.has(key)) filters.push([key, value]);
  }

  const headers: Record<string, string> = {};
  request.headers.forEach((value, key) => {
    headers[key] = value;
  });

  let body: unknown;
  if (bodyText) {
    try {
      body = JSON.parse(bodyText);
    } catch {
      body = bodyText;
    }
  }

  return {
    method: request.method,
    url,
    table: isRpc ? '' : decodeURIComponent(rest),
    rpc: isRpc ? decodeURIComponent(rest.slice('rpc/'.length)) : null,
    select: url.searchParams.get('select'),
    order: url.searchParams.get('order'),
    limit: url.searchParams.get('limit'),
    offset: url.searchParams.get('offset'),
    filters,
    headers,
    body,
  };
}

/**
 * Dispatches one request through the real router and returns both the response
 * and everything the handler sent upstream.
 *
 * The `fetch` stub is installed and removed around the single call, so a test
 * that throws cannot leak it into the next one.
 */
export async function callRoute(options: CallOptions): Promise<RouteCall> {
  const method = options.method ?? 'GET';
  const principal = principalFor(options.role ?? 'teacher', options.userId);
  const calls: Capture[] = [];

  const originalFetch = globalThis.fetch;
  // Annotated rather than asserted, so the parameters are contextually typed
  // from whichever `fetch` the compiler has — the DOM lib and
  // @cloudflare/workers-types declare different signatures and this file is
  // read under the second.
  const stub: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    // Read the body here, not lazily: the Request is discarded straight after.
    const bodyText = request.method === 'GET' || request.method === 'DELETE'
      ? ''
      : await request.clone().text();
    const capture = decode(request, bodyText);
    calls.push(capture);

    const reply = options.reply?.(capture) ?? {};
    const rows = reply.rows ?? [];
    return new Response(JSON.stringify(rows), {
      status: reply.status ?? 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  globalThis.fetch = stub;

  try {
    const url = new URL(`https://school.example.test${options.path}`);
    const request = new Request(url, {
      method,
      ...(options.body === undefined
        ? {}
        : {
            body: JSON.stringify(options.body),
            headers: { 'content-type': 'application/json' },
          }),
    });

    const match = authedRouter().match(method, url.pathname);
    if (!match) throw new Error(`no route for ${method} ${url.pathname}`);

    const ctx: AuthedContext = {
      request,
      url,
      env: { ...testEnv(), ...options.env },
      config: {
        appName: 'LessonWell',
        timezone: 'Asia/Kolkata',
        environment: 'development',
        isProduction: false,
        aiProvider: 'gemini',
        aiModel: 'gemini-3.5-flash-lite',
        capabilities: { database: true, ai: false, push: false },
      },
      log: silentLogger(),
      requestId: 'test-request',
      waitUntil: () => {},
      principal,
    } as unknown as AuthedContext;

    let response: Response;
    try {
      response = await match.handler(ctx, match.params);
    } catch (error) {
      // Mirrors the dispatcher in worker/index.ts, so a test can assert a 403
      // the way a client would see it rather than catching an exception.
      if (!(error instanceof ApiError)) throw error;
      response = errorResponse(error, 'test-request');
    }

    const text = await response.clone().text();
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = text;
    }

    return {
      status: response.status,
      response,
      json: parsed,
      calls,
      one(table: string): Capture {
        const matching = calls.filter((c) => c.table === table);
        if (matching.length !== 1) {
          throw new Error(
            `expected exactly one call to \`${table}\`, got ${matching.length} (tables called: ${
              calls.map((c) => c.rpc ?? c.table).join(', ') || 'none'
            })`,
          );
        }
        return matching[0]!;
      },
    };
  } finally {
    globalThis.fetch = originalFetch;
  }
}
