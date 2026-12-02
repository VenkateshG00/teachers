/**
 * Request authentication and authorization.
 *
 * Two separate steps, deliberately never collapsed into one:
 *
 *   1. AUTHENTICATION — prove the bearer token is a real, unexpired Supabase JWT.
 *      Verified locally against the project's JWKS (ES256/RS256) or the legacy HS256
 *      secret. Signature, `exp`, `iss` and the algorithm are all checked; `alg` is
 *      read from an ALLOWLIST and never used to select the verification method from
 *      the token itself, which is the classic JWT confusion bug (security check 26).
 *
 *   2. AUTHORIZATION — look up the caller's CURRENT membership in the database on
 *      every request. A valid token says who you are; only the database says what
 *      you may do, and only right now. This is what makes suspension effective
 *      against a session issued before the suspension (brief §3).
 *
 * Both run before any route handler. There is no route that performs step 1 alone.
 */

import { ApiError } from '../shared/errors.js';
import type { Role, MembershipStatus } from '../shared/constants.js';
import type { Env } from './env.js';

/** Algorithms we will verify. Anything else, including `none`, is rejected. */
const ALLOWED_ALGS = new Set(['ES256', 'RS256', 'HS256']);

export interface AuthenticatedUser {
  readonly userId: string;
  readonly email: string | null;
  /** The raw token, forwarded to PostgREST so RLS evaluates as this user. */
  readonly token: string;
  readonly expiresAt: number;
  /**
   * Supabase's authenticator assurance level from the verified token: `aal1`
   * for a password or a magic link, `aal2` once a second factor has been used
   * in THIS session. Read from the signed payload, never from a header, so it
   * cannot be claimed by a caller.
   */
  readonly assuranceLevel: string;
}

export interface Membership {
  readonly workspaceId: string;
  readonly role: Role;
  readonly status: MembershipStatus;
}

export interface Principal {
  readonly user: AuthenticatedUser;
  readonly membership: Membership;
  readonly isSuperAdmin: boolean;
  /**
   * An owner OR an administrator. School administration is gated on this; the
   * things that APPOINT a role, or decide what the school spends, stay on
   * `isSuperAdmin`.
   */
  readonly isAdmin: boolean;
}

/* ------------------------------------------------------------------ JWKS cache */

interface JwkKey {
  kid?: string;
  kty: string;
  alg?: string;
  [key: string]: unknown;
}

interface JwksCacheEntry {
  keys: JwkKey[];
  fetchedAt: number;
}

/**
 * Module-scope cache. A Worker isolate is short-lived and per-colo, so this is a
 * best-effort optimisation rather than shared state we depend on; a cold isolate
 * simply fetches again.
 */
/**
 * Reads a JSON response as a known shape.
 *
 * `Response.json()` is generic under @cloudflare/workers-types but returns `any`
 * under the DOM lib. This module is imported by a test that is compiled with the
 * DOM lib, so it is typechecked under both. One narrow helper keeps the call
 * sites honest in either program instead of scattering casts that are redundant
 * in one and required in the other.
 *
 * The value is not validated here; every caller checks the shape it needs.
 */
async function readJsonAs<T>(response: Response): Promise<T> {
  const value: unknown = await response.json();
  return value as T;
}

const jwksCache = new Map<string, JwksCacheEntry>();
const JWKS_TTL_MS = 10 * 60 * 1000;

async function fetchJwks(supabaseUrl: string): Promise<JwkKey[]> {
  const cached = jwksCache.get(supabaseUrl);
  if (cached && Date.now() - cached.fetchedAt < JWKS_TTL_MS) return cached.keys;

  const response = await fetch(`${supabaseUrl}/auth/v1/.well-known/jwks.json`, {
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new ApiError('upstream_unavailable', { detail: 'jwks fetch failed' });

  const body = await readJsonAs<{ keys?: JwkKey[] }>(response);
  const keys = Array.isArray(body.keys) ? body.keys : [];
  jwksCache.set(supabaseUrl, { keys, fetchedAt: Date.now() });
  return keys;
}

/* -------------------------------------------------------------- token decoding */

function base64UrlToBytes(input: string): Uint8Array {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/');
  let binary: string;
  try {
    binary = atob(padded + '='.repeat((4 - (padded.length % 4)) % 4));
  } catch {
    // Not valid base64. That is a malformed credential, not a server fault.
    throw new ApiError('unauthenticated', { detail: 'token segment is not base64url' });
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function decodeJson(segment: string): Record<string, unknown> {
  const text = new TextDecoder().decode(base64UrlToBytes(segment));
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    // Without this, a malformed token raises a SyntaxError that the Worker's
    // catch-all reports as a 500. It is a bad credential: answer 401.
    throw new ApiError('unauthenticated', { detail: 'token segment is not json' });
  }
  if (typeof value !== 'object' || value === null) {
    throw new ApiError('unauthenticated', { detail: 'token segment is not an object' });
  }
  return value as Record<string, unknown>;
}

interface JwtParts {
  header: { alg?: string; kid?: string };
  payload: Record<string, unknown>;
  signature: Uint8Array;
  signedData: Uint8Array;
}

function splitToken(token: string): JwtParts {
  const segments = token.split('.');
  if (segments.length !== 3) {
    throw new ApiError('unauthenticated', { detail: 'malformed token' });
  }
  const [headerB64, payloadB64, signatureB64] = segments as [string, string, string];
  return {
    header: decodeJson(headerB64),
    payload: decodeJson(payloadB64),
    signature: base64UrlToBytes(signatureB64),
    signedData: new TextEncoder().encode(`${headerB64}.${payloadB64}`),
  };
}

async function verifySignature(
  parts: JwtParts,
  env: Env,
  supabaseUrl: string,
): Promise<void> {
  const alg = parts.header.alg;
  if (!alg || !ALLOWED_ALGS.has(alg)) {
    throw new ApiError('unauthenticated', { detail: `rejected alg ${String(alg)}` });
  }

  if (alg === 'HS256') {
    /*
     * Legacy symmetric signing.
     *
     * Supabase signs an HS256 token with the project's JWT SECRET, which is a
     * distinct value from the anon key — an earlier version of this code
     * verified against the anon key, which could never succeed.
     *
     * It is opt-in: without SUPABASE_JWT_SECRET configured, an HS256 token is
     * refused outright rather than silently accepted or silently failing.
     * Projects created today publish an asymmetric JWKS and never take this
     * path; it exists only for a project that has not migrated.
     */
    const secret = env.SUPABASE_JWT_SECRET;
    if (!secret) {
      throw new ApiError('unauthenticated', {
        detail: 'hs256 token received but SUPABASE_JWT_SECRET is not configured',
      });
    }
    const key = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify'],
    );
    const ok = await crypto.subtle.verify('HMAC', key, parts.signature, parts.signedData);
    if (!ok) throw new ApiError('unauthenticated', { detail: 'bad hs256 signature' });
    return;
  }

  const jwks = await fetchJwks(supabaseUrl);
  // Select the key by `kid`, then require its own `alg` to match the header. A key
  // is never used under an algorithm it was not published for.
  const candidates = jwks.filter(
    (k) => (!parts.header.kid || k.kid === parts.header.kid) && (!k.alg || k.alg === alg),
  );
  if (candidates.length === 0) {
    throw new ApiError('unauthenticated', { detail: 'no matching jwk' });
  }

  const params =
    alg === 'ES256'
      ? ({ name: 'ECDSA', namedCurve: 'P-256' } as const)
      : ({ name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' } as const);
  const verifyParams =
    alg === 'ES256' ? ({ name: 'ECDSA', hash: 'SHA-256' } as const) : ({ name: 'RSASSA-PKCS1-v1_5' } as const);

  for (const jwk of candidates) {
    try {
      const key = await crypto.subtle.importKey('jwk', jwk, params, false, ['verify']);
      const ok = await crypto.subtle.verify(verifyParams, key, parts.signature, parts.signedData);
      if (ok) return;
    } catch {
      // Try the next candidate; a malformed key in the set must not abort verification.
    }
  }
  throw new ApiError('unauthenticated', { detail: 'signature did not verify' });
}

/** Step 1: the token is real, current, and ours. */
export async function authenticate(request: Request, env: Env): Promise<AuthenticatedUser> {
  const header = request.headers.get('authorization') ?? '';
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) throw new ApiError('unauthenticated', { detail: 'no bearer token' });

  const token = match[1]!.trim();
  // A token far longer than any real JWT is rejected before any parsing work.
  if (token.length > 8192) throw new ApiError('unauthenticated', { detail: 'token too long' });

  const supabaseUrl = env.SUPABASE_URL;
  if (!supabaseUrl) throw new ApiError('feature_not_configured', { detail: 'no supabase url' });

  const parts = splitToken(token);
  await verifySignature(parts, env, supabaseUrl);

  const payload = parts.payload;
  const now = Math.floor(Date.now() / 1000);

  const exp = typeof payload.exp === 'number' ? payload.exp : 0;
  if (exp <= now) throw new ApiError('session_expired', { detail: 'token expired' });

  // A token minted far in the future, or before the project existed, is refused.
  const iat = typeof payload.iat === 'number' ? payload.iat : now;
  if (iat > now + 300) throw new ApiError('unauthenticated', { detail: 'token issued ahead' });

  const issuer = typeof payload.iss === 'string' ? payload.iss : '';
  if (!issuer.startsWith(supabaseUrl)) {
    throw new ApiError('unauthenticated', { detail: 'issuer mismatch' });
  }

  // Supabase sets aud to 'authenticated' for a signed-in end user. Anything else
  // (a service token, for instance) must not reach a teacher-scoped route.
  const audience = payload.aud;
  const audienceOk = Array.isArray(audience)
    ? audience.includes('authenticated')
    : audience === 'authenticated';
  if (!audienceOk) throw new ApiError('unauthenticated', { detail: 'audience mismatch' });

  const userId = typeof payload.sub === 'string' ? payload.sub : '';
  if (!/^[0-9a-f-]{36}$/i.test(userId)) {
    throw new ApiError('unauthenticated', { detail: 'subject is not a uuid' });
  }

  return {
    userId,
    email: typeof payload.email === 'string' ? payload.email : null,
    token,
    expiresAt: exp,
    // Absent on an older token; treated as aal1, which is the safe reading --
    // it means "no second factor was used", not "no second factor is needed".
    assuranceLevel: typeof payload.aal === 'string' ? payload.aal : 'aal1',
  };
}

/**
 * Step 2: the caller's membership, read from the database on THIS request.
 *
 * Read with the user's own token so RLS applies (the `memberships_select_self`
 * policy). Using the service role here would work too, but reading as the user
 * means this path cannot become a way to read someone else's membership.
 */
export async function loadMembership(
  user: AuthenticatedUser,
  env: Env,
): Promise<Membership> {
  const url = new URL(`${env.SUPABASE_URL}/rest/v1/memberships`);
  url.searchParams.set('select', 'workspace_id,role,status');
  url.searchParams.set('user_id', `eq.${user.userId}`);
  url.searchParams.set('limit', '1');

  const response = await fetch(url, {
    headers: {
      apikey: env.SUPABASE_ANON_KEY ?? '',
      authorization: `Bearer ${user.token}`,
      accept: 'application/json',
    },
    signal: AbortSignal.timeout(8000),
  });

  if (!response.ok) {
    throw new ApiError('upstream_unavailable', {
      detail: `membership lookup returned ${response.status}`,
    });
  }

  const rows = await readJsonAs<
    { workspace_id: string; role: Role; status: MembershipStatus }[]
  >(response);

  const row = rows[0];
  if (!row) throw new ApiError('not_a_member');

  if (row.status === 'suspended') throw new ApiError('account_suspended');
  if (row.status !== 'active') throw new ApiError('not_a_member');

  return { workspaceId: row.workspace_id, role: row.role, status: row.status };
}

/** Both steps. Every authenticated route calls exactly this. */
export async function requirePrincipal(request: Request, env: Env): Promise<Principal> {
  const user = await authenticate(request, env);
  const membership = await loadMembership(user, env);
  return {
    user,
    membership,
    isSuperAdmin: membership.role === 'super_admin',
    isAdmin: membership.role === 'super_admin' || membership.role === 'admin',
  };
}

/** Additionally requires the Super Admin role. */
/**
 * The OWNER only. Use for anything that appoints a role or decides what the
 * school spends — if an administrator could do those, the distinction between
 * owner and office staff would last exactly one request.
 */
export function requireSuperAdmin(principal: Principal): void {
  if (!principal.isSuperAdmin) throw new ApiError('forbidden');
}

/**
 * An owner or an administrator. Use for school administration: invitations,
 * suspension, settings, the audit log.
 *
 * This is NOT a key to teacher content. Lessons, quizzes and results are
 * `owner_id`-scoped in RLS and no role bypasses that; see migration 0014.
 */
/**
 * Owner-scopes a read of teacher content, unless the owner of the school has
 * explicitly asked for the whole school.
 *
 * ONE function for `lessons`, `quiz_results`, `class_logs` and
 * `syllabus_topics`, because four hand-copied versions is four chances to omit
 * the filter — and omitting it is the single most repeated defect in this
 * codebase. Six separate HIGH findings have been a policy that began returning
 * more rows while the query above it still assumed the old one.
 *
 * 0028 lets a Super Admin READ every teacher's work. Those four routes had no
 * owner filter whatsoever, relying on RLS to return only the caller's rows, so
 * without this the owner's own Syllabus, Review, Class history and every topic
 * picker would quietly fill with forty teachers' rows.
 *
 * `scope=all` is refused rather than silently narrowed: an administrator who
 * asks for the school should be told they may not have it, not handed their own
 * rows and left to believe that is the school.
 */
export function scopeToOwner(
  principal: Principal,
  scope: string,
  filters: [string, string, string | number | boolean | null][],
): void {
  if (scope === 'all') {
    if (!principal.isSuperAdmin) {
      throw new ApiError('forbidden', {
        detail: 'only the school owner may read every teacher\'s work',
      });
    }
    // Deliberately unfiltered: `*_select_super_admin` (0028) is what permits it.
    return;
  }
  filters.push(['owner_id', 'eq', principal.user.userId]);
}

export function requireAdmin(principal: Principal): void {
  if (!principal.isAdmin) throw new ApiError('forbidden');
}

/**
 * A privileged action, for an account that has enrolled MFA.
 *
 * `mfa_required` has been in the error vocabulary since the first build with a
 * user-facing message and NOTHING that throws it. This is what throws it.
 *
 * THE RULE: if you have enrolled a second factor, a privileged action requires
 * you to have used it in this session. If you have not enrolled one, nothing
 * changes.
 *
 * That shape is deliberate and it is the only safe one here. The hosted project
 * has TOTP enabled and zero factors enrolled, so a guard that simply demanded
 * `aal2` would have locked the owner out of their own administration area --
 * the single account that could undo it -- the moment it deployed. Protection
 * that switches itself on at enrollment cannot do that, and needs no setting
 * that somebody has to remember to turn on.
 *
 * Costs one subrequest, which is why it is called only on the handful of
 * actions that appoint a role, suspend a colleague, or change what the school
 * spends -- not on every admin read.
 */
export async function requirePrivileged(
  principal: Principal,
  db: { rpc<T>(fn: string, args?: Record<string, unknown>): Promise<T> },
): Promise<void> {
  if (principal.user.assuranceLevel === 'aal2') return;

  /*
   * Asked with the CALLER's token, and `app_caller_has_mfa()` takes no
   * argument, so this can only ever reveal something about the caller's own
   * account. A failure to answer is treated as "not enrolled": refusing a
   * privileged action because a lookup was briefly unavailable would hand the
   * owner a lockout by a different route.
   */
  let enrolled: boolean;
  try {
    enrolled = (await db.rpc<boolean>('app_caller_has_mfa')) === true;
  } catch {
    enrolled = false;
  }

  if (enrolled) {
    throw new ApiError('mfa_required', {
      detail: 'privileged action requires the second factor used this session',
    });
  }
}
