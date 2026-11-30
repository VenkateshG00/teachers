/**
 * Fixed-window rate limiting (security check 28).
 *
 * Counters live in Postgres because it is already a dependency and the increment is
 * transactional, so two concurrent requests cannot both read the same pre-increment
 * value. At this scale — one school — the write cost is negligible.
 *
 * Buckets are keyed by user where there is one, and by IP otherwise. The IP comes
 * from `CF-Connecting-IP`, which Cloudflare sets and a client cannot forge; the
 * `X-Forwarded-For` header is deliberately NOT consulted, because it is attacker-
 * controlled and would let one client occupy unlimited buckets.
 */

import { ApiError } from '../shared/errors.js';
import type { Env } from './env.js';
import type { Logger } from './log.js';
import { serviceClient } from './supabase.js';

export interface RateLimitRule {
  readonly limit: number;
  readonly windowSeconds: number;
}

export const RATE_LIMITS = {
  /** AI generation. Deliberately tight: the free provider quota is the real scarcity. */
  ai: { limit: 10, windowSeconds: 60 },
  /*
   * Browsing DIKSHA is an outbound call that costs someone else's service, but
   * it is NOT an AI call. Sharing the `ai` bucket meant eleven searches in a
   * minute left a teacher unable to draft a lesson, and the reverse -- the two
   * compete for one counter that exists to protect a provider quota DIKSHA has
   * nothing to do with. Looser than `ai` because browsing is iterative.
   */
  diksha: { limit: 20, windowSeconds: 60 },
  /** Ordinary reads and writes. Generous enough that normal use never notices. */
  api: { limit: 240, windowSeconds: 60 },
  /** Writes, which cost more than reads. */
  write: { limit: 90, windowSeconds: 60 },
  /** Administrative actions: invites, suspension, settings. */
  admin: { limit: 30, windowSeconds: 60 },
  /** File uploads and spreadsheet imports. */
  upload: { limit: 12, windowSeconds: 300 },
} as const satisfies Record<string, RateLimitRule>;

export type RateLimitName = keyof typeof RATE_LIMITS;

export function clientIp(request: Request): string {
  return request.headers.get('cf-connecting-ip') ?? 'unknown';
}

/**
 * Consumes one unit, or throws.
 *
 * Two failure modes, treated differently on purpose:
 *
 *  - MISCONFIGURATION fails CLOSED. If the service-role key is missing there is
 *    no limiter at all, and silently allowing every request would mean a
 *    deployment that forgot one secret runs with no rate limiting anywhere —
 *    including the pre-authentication IP limit that stops a flood from being
 *    amplified into signature verification work. That is a deployment error,
 *    and it should be loud.
 *
 *  - A TRANSIENT failure to reach the limiter fails OPEN. The database being
 *    briefly unavailable should degrade rate limiting, not take the whole
 *    application down, and an unreachable database already disables most of
 *    the API anyway. The event is logged so a sustained outage is visible.
 */
export async function enforceRateLimit(
  env: Env,
  log: Logger,
  name: RateLimitName,
  subject: string,
): Promise<void> {
  const rule = RATE_LIMITS[name];
  const bucket = `${name}:${subject}`.slice(0, 160);

  // Checked before the try, so a configuration fault cannot be swallowed by the
  // transient-failure path below.
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
    log.error({
      code: `ratelimit.${name}`,
      note: 'service role key missing; refusing to run without rate limiting',
    });
    throw new ApiError('feature_not_configured', { detail: 'rate limiter not configured' });
  }

  let allowed: boolean;
  try {
    const db = serviceClient(env);
    allowed = await db.rpc<boolean>(
      'app_rate_limit_hit',
      { p_bucket: bucket, p_limit: rule.limit, p_window_seconds: rule.windowSeconds },
      4000,
    );
  } catch (error) {
    log.exception({ code: `ratelimit.${name}`, note: 'limiter unavailable, allowing' }, error);
    return;
  }

  if (!allowed) {
    log.warn({ code: `ratelimit.${name}`, note: 'request refused' });
    throw new ApiError('rate_limited');
  }
}
