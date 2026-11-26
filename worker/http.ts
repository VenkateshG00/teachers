/**
 * HTTP plumbing: a small router, bounded body parsing, and the security headers
 * every response carries.
 */

import { z } from 'zod';
import { ApiError } from '../shared/errors.js';
import type { ApiErrorBody } from '../shared/errors.js';

/* ------------------------------------------------------------------- responses */

export function json(data: unknown, status = 200, headers: HeadersInit = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  });
}

export function noContent(): Response {
  return new Response(null, { status: 204 });
}

export function errorResponse(error: ApiError, requestId: string): Response {
  const body: ApiErrorBody = error.toBody(requestId);
  const headers: Record<string, string> = {};
  // Give a rate-limited or quota-exhausted client something to wait for rather
  // than letting it retry immediately in a loop.
  if (error.code === 'rate_limited') headers['retry-after'] = '60';
  if (error.code === 'ai_quota_exhausted') headers['retry-after'] = '3600';
  return json(body, error.status, headers);
}

/**
 * Security headers (check 46), applied to every response including static assets.
 *
 * The CSP is strict and self-only. There is no `unsafe-inline` for scripts; Vite
 * emits external modules, so nothing needs it. `connect-src` is 'self' plus the
 * Supabase origin, because the browser talks directly to Supabase Auth for sign-in
 * and to Storage for signed-URL downloads — the AI provider is never contacted from
 * the browser, so it is deliberately absent.
 */
export function securityHeaders(supabaseUrl: string | undefined, isProduction: boolean): Record<string, string> {
  const supabaseOrigin = (() => {
    if (!supabaseUrl) return '';
    try {
      return new URL(supabaseUrl).origin;
    } catch {
      return '';
    }
  })();

  const connect = ["'self'", supabaseOrigin, supabaseOrigin.replace('https://', 'wss://')]
    .filter(Boolean)
    .join(' ');

  const csp = [
    "default-src 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
    "script-src 'self'",
    // Style attributes are used for diagram geometry computed from validated
    // numbers; no stylesheet or style element is ever built from user input.
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    `connect-src ${connect}`,
    "manifest-src 'self'",
    "worker-src 'self'",
    ...(isProduction ? ['upgrade-insecure-requests'] : []),
  ].join('; ');

  return {
    'content-security-policy': csp,
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'strict-origin-when-cross-origin',
    'x-frame-options': 'DENY',
    'permissions-policy': 'camera=(), microphone=(), geolocation=(), interest-cohort=()',
    'cross-origin-opener-policy': 'same-origin',
    'cross-origin-resource-policy': 'same-origin',
    ...(isProduction
      ? { 'strict-transport-security': 'max-age=31536000; includeSubDomains' }
      : {}),
  };
}

export function withHeaders(response: Response, headers: Record<string, string>): Response {
  const merged = new Headers(response.headers);
  for (const [key, value] of Object.entries(headers)) merged.set(key, value);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: merged,
  });
}

/* ----------------------------------------------------------------- body parsing */

/** Hard ceiling on a JSON request body, checked before the body is read. */
const MAX_JSON_BYTES = 512 * 1024;

export async function readJson<T>(request: Request, schema: z.ZodType<T>): Promise<T> {
  const contentType = request.headers.get('content-type') ?? '';
  if (!contentType.includes('application/json')) {
    throw new ApiError('unsupported_media_type', { detail: `content-type ${contentType}` });
  }

  const declared = Number(request.headers.get('content-length') ?? '0');
  if (declared > MAX_JSON_BYTES) throw new ApiError('payload_too_large');

  const text = await request.text();
  // A missing or lying content-length is caught here, after the fact but before parse.
  if (text.length > MAX_JSON_BYTES) throw new ApiError('payload_too_large');

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ApiError('invalid_request', { detail: 'body is not valid json' });
  }

  return parseOrThrow(schema, raw);
}

/**
 * Validates with Zod and converts failures into field messages that are safe to
 * show. Only our own schema messages are surfaced; the offending value never is.
 */
export function parseOrThrow<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;

  const fields: Record<string, string> = {};
  for (const issue of result.error.issues.slice(0, 20)) {
    const path = issue.path.join('.') || '_';
    if (!fields[path]) fields[path] = issue.message;
  }
  throw new ApiError('validation_failed', { fields });
}

export function parseQuery<T>(url: URL, schema: z.ZodType<T>): T {
  const raw: Record<string, string> = {};
  for (const [key, value] of url.searchParams) raw[key] = value;
  return parseOrThrow(schema, raw);
}

/* ----------------------------------------------------------------------- router */

export type RouteParams = Readonly<Record<string, string>>;

export interface RouteMatch<Ctx> {
  readonly handler: (ctx: Ctx, params: RouteParams) => Promise<Response>;
  readonly params: RouteParams;
  /** The route PATTERN, safe to log. */
  readonly pattern: string;
}

interface Route<Ctx> {
  readonly method: string;
  readonly pattern: string;
  readonly segments: readonly string[];
  readonly handler: (ctx: Ctx, params: RouteParams) => Promise<Response>;
}

/**
 * A small path router. Written rather than imported because the needs are modest
 * (exact segments and `:name` parameters) and a dependency here would be one more
 * thing in the supply chain for no benefit (security check 38).
 */
export class Router<Ctx> {
  private readonly routes: Route<Ctx>[] = [];

  add(
    method: string,
    pattern: string,
    handler: (ctx: Ctx, params: RouteParams) => Promise<Response>,
  ): this {
    this.routes.push({
      method,
      pattern,
      segments: pattern.split('/').filter(Boolean),
      handler,
    });
    return this;
  }

  get(p: string, h: (ctx: Ctx, params: RouteParams) => Promise<Response>): this {
    return this.add('GET', p, h);
  }
  post(p: string, h: (ctx: Ctx, params: RouteParams) => Promise<Response>): this {
    return this.add('POST', p, h);
  }
  patch(p: string, h: (ctx: Ctx, params: RouteParams) => Promise<Response>): this {
    return this.add('PATCH', p, h);
  }
  delete(p: string, h: (ctx: Ctx, params: RouteParams) => Promise<Response>): this {
    return this.add('DELETE', p, h);
  }

  match(method: string, pathname: string): RouteMatch<Ctx> | null {
    const parts = pathname.split('/').filter(Boolean);

    for (const route of this.routes) {
      if (route.method !== method) continue;
      if (route.segments.length !== parts.length) continue;

      const params: Record<string, string> = {};
      let matched = true;

      for (let i = 0; i < route.segments.length; i += 1) {
        const expected = route.segments[i]!;
        const actual = parts[i]!;
        if (expected.startsWith(':')) {
          params[expected.slice(1)] = decodeURIComponent(actual);
        } else if (expected !== actual) {
          matched = false;
          break;
        }
      }

      if (matched) return { handler: route.handler, params, pattern: route.pattern };
    }
    return null;
  }

  /** Methods allowed at a path, for a correct 405 response. */
  allowedMethods(pathname: string): string[] {
    const parts = pathname.split('/').filter(Boolean);
    const allowed = new Set<string>();
    for (const route of this.routes) {
      if (route.segments.length !== parts.length) continue;
      const matches = route.segments.every(
        (segment, i) => segment.startsWith(':') || segment === parts[i],
      );
      if (matches) allowed.add(route.method);
    }
    return [...allowed];
  }
}

/** A route parameter that must be a uuid. Rejects before any database call. */
export function requireUuid(params: RouteParams, name: string): string {
  const value = params[name];
  if (!value || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
    throw new ApiError('invalid_request', { fields: { [name]: 'expected an identifier' } });
  }
  return value;
}
