/**
 * Typed access to Supabase PostgREST.
 *
 * Two clients, with a deliberate asymmetry (security checks 05, 41):
 *
 *   userClient(principal)  — sends the teacher's own JWT. Every query runs under
 *                            RLS as that teacher. This is used for ALL ordinary
 *                            data access, so even a route with a logic bug cannot
 *                            read another teacher's rows.
 *
 *   serviceClient(env)     — sends the service-role key, which bypasses RLS. Used
 *                            only for: membership administration, audit writes,
 *                            quota reservation, and the scheduled reminder sweep.
 *                            Each caller checks authorization itself first. The
 *                            module exports it separately and the name is
 *                            deliberately conspicuous in a diff.
 *
 * Values are always passed as PostgREST parameters or JSON bodies, never
 * concatenated into a filter string (security check 17).
 */

import { ApiError } from '../shared/errors.js';
import type { Env } from './env.js';
import type { Principal } from './auth.js';

const DEFAULT_TIMEOUT_MS = 10_000;

export interface QueryOptions {
  readonly select?: string;
  /** PostgREST filters as (column, operator, value) triples; values are escaped. */
  readonly filters?: readonly [string, string, string | number | boolean | null][];
  readonly order?: string;
  readonly limit?: number;
  readonly offset?: number;
  readonly single?: boolean;
  readonly timeoutMs?: number;
}

export interface SupabaseClient {
  select<T>(table: string, options?: QueryOptions): Promise<T[]>;
  insert<T>(table: string, rows: unknown, options?: { select?: string }): Promise<T[]>;
  update<T>(table: string, patch: unknown, options: QueryOptions): Promise<T[]>;
  delete(table: string, options: QueryOptions): Promise<void>;
  /** Calls a Postgres function. Arguments are sent as a JSON body, never inlined. */
  rpc<T>(fn: string, args: Record<string, unknown>, timeoutMs?: number): Promise<T>;
}

/**
 * PostgREST reserves several characters inside filter values. Rather than try to
 * escape them, any value containing one is sent quoted, which PostgREST unquotes
 * verbatim. Values are never interpolated into the operator or column position.
 */
function encodeFilterValue(value: string | number | boolean | null): string {
  if (value === null) return 'null';
  const text = String(value);
  if (/[,.()"'\s]/.test(text)) return `"${text.replace(/"/g, '\\"')}"`;
  return text;
}

function buildUrl(base: string, table: string, options: QueryOptions = {}): URL {
  const url = new URL(`${base}/rest/v1/${encodeURIComponent(table)}`);
  if (options.select) url.searchParams.set('select', options.select);
  for (const [column, operator, value] of options.filters ?? []) {
    // The column and operator come only from our own code, never from a request.
    if (operator === 'raw') {
      // A composite condition such as PostgREST's `or=(...)`, which takes the
      // whole expression as the parameter value with no operator prefix. Only
      // ever built from literals in our own code.
      url.searchParams.append(column, String(value));
      continue;
    }
    url.searchParams.append(column, `${operator}.${encodeFilterValue(value)}`);
  }
  if (options.order) url.searchParams.set('order', options.order);
  if (options.limit !== undefined) url.searchParams.set('limit', String(options.limit));
  if (options.offset !== undefined) url.searchParams.set('offset', String(options.offset));
  return url;
}

function createClient(baseUrl: string, apiKey: string, authToken: string): SupabaseClient {
  const request = async (
    url: URL,
    init: RequestInit & { timeoutMs?: number },
  ): Promise<Response> => {
    const { timeoutMs = DEFAULT_TIMEOUT_MS, ...rest } = init;
    let response: Response;
    try {
      response = await fetch(url, {
        ...rest,
        headers: {
          apikey: apiKey,
          authorization: `Bearer ${authToken}`,
          'content-type': 'application/json',
          accept: 'application/json',
          ...(rest.headers as Record<string, string> | undefined),
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      // A network failure or timeout. The cause is logged by the caller; the client
      // is told only that an upstream is unavailable (security check 12).
      throw new ApiError('upstream_unavailable', {
        detail: `postgrest fetch failed: ${(error as Error).name}`,
      });
    }

    if (!response.ok) {
      // PostgREST's body often contains the failing SQL fragment and column names.
      // It is read for the server-side detail only and never returned to a client.
      const body = await response.text().catch(() => '');
      if (response.status === 401 || response.status === 403) {
        throw new ApiError('forbidden', { detail: `postgrest ${response.status}` });
      }
      if (response.status === 409) {
        throw new ApiError('already_exists', { detail: `postgrest 409: ${body.slice(0, 200)}` });
      }
      if (response.status === 404) {
        throw new ApiError('not_found', { detail: 'postgrest 404' });
      }
      throw new ApiError('internal_error', {
        detail: `postgrest ${response.status}: ${body.slice(0, 300)}`,
      });
    }
    return response;
  };

  const parse = async <T>(response: Response): Promise<T[]> => {
    if (response.status === 204) return [];
    const text = await response.text();
    if (!text) return [];
    const value: unknown = JSON.parse(text);
    return Array.isArray(value) ? (value as T[]) : [value as T];
  };

  return {
    async select<T>(table: string, options: QueryOptions = {}): Promise<T[]> {
      const url = buildUrl(baseUrl, table, options);
      const response = await request(url, {
        method: 'GET',
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      });
      return parse<T>(response);
    },

    async insert<T>(table: string, rows: unknown, options: { select?: string } = {}): Promise<T[]> {
      const url = buildUrl(baseUrl, table, options.select ? { select: options.select } : {});
      const response = await request(url, {
        method: 'POST',
        body: JSON.stringify(rows),
        headers: { prefer: 'return=representation' },
      });
      return parse<T>(response);
    },

    async update<T>(table: string, patch: unknown, options: QueryOptions): Promise<T[]> {
      if (!options.filters || options.filters.length === 0) {
        // An unfiltered UPDATE would rewrite the whole table. RLS would narrow it to
        // the caller's rows, but a bug that wipes one teacher's data is still a bug.
        throw new ApiError('internal_error', { detail: 'refusing unfiltered update' });
      }
      const url = buildUrl(baseUrl, table, options);
      const response = await request(url, {
        method: 'PATCH',
        body: JSON.stringify(patch),
        headers: { prefer: 'return=representation' },
      });
      return parse<T>(response);
    },

    async delete(table: string, options: QueryOptions): Promise<void> {
      if (!options.filters || options.filters.length === 0) {
        throw new ApiError('internal_error', { detail: 'refusing unfiltered delete' });
      }
      const url = buildUrl(baseUrl, table, options);
      await request(url, { method: 'DELETE' });
    },

    async rpc<T>(fn: string, args: Record<string, unknown>, timeoutMs?: number): Promise<T> {
      const url = new URL(`${baseUrl}/rest/v1/rpc/${encodeURIComponent(fn)}`);
      const response = await request(url, {
        method: 'POST',
        body: JSON.stringify(args),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      });
      const text = await response.text();
      return (text ? JSON.parse(text) : null) as T;
    },
  };
}

/** Runs as the signed-in teacher. RLS applies. Use this by default. */
export function userClient(principal: Principal, env: Env): SupabaseClient {
  if (!env.SUPABASE_URL || !env.SUPABASE_ANON_KEY) {
    throw new ApiError('feature_not_configured', { detail: 'supabase not configured' });
  }
  return createClient(env.SUPABASE_URL, env.SUPABASE_ANON_KEY, principal.user.token);
}

/**
 * A client for an authenticated user who is NOT yet a workspace member.
 *
 * `userClient` needs a Principal, which requires membership — but the
 * invitation-claim path runs precisely when membership does not exist yet. This
 * sends the user's own verified token, so `auth.uid()` is their id and RLS
 * applies to them as it always would.
 *
 * It must NOT be used as a convenience elsewhere: skipping the membership check
 * is the whole point of it, and that check is what makes suspension effective.
 */
export function preMembershipClient(token: string, env: Env): SupabaseClient {
  if (!env.SUPABASE_URL || !env.SUPABASE_ANON_KEY) {
    throw new ApiError('feature_not_configured', { detail: 'supabase not configured' });
  }
  return createClient(env.SUPABASE_URL, env.SUPABASE_ANON_KEY, token);
}

/**
 * BYPASSES RLS. Every call site must have already established that the caller is
 * permitted, and must scope its own queries by workspace_id.
 */
export function serviceClient(env: Env): SupabaseClient {
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
    throw new ApiError('feature_not_configured', { detail: 'service role not configured' });
  }
  return createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, env.SUPABASE_SERVICE_ROLE_KEY);
}
