/**
 * The Worker's environment, and the rule that a feature stays OFF until it is fully
 * configured.
 *
 * The brief requires optional services to be "disabled until configured" and the app
 * to "degrade gracefully". That is implemented as capability flags derived from the
 * secrets actually present, computed once per request. No route asks "is the key
 * set?"; each asks `caps.ai` or `caps.push`, so a half-configured service (a VAPID
 * public key but no private key, say) is uniformly treated as off rather than
 * failing at the moment of use.
 */

export interface Env {
  // Static assets, bound in wrangler.jsonc.
  readonly ASSETS: Fetcher;

  // --- vars (public, non-secret) ---
  readonly APP_NAME?: string;
  readonly SCHOOL_TIMEZONE?: string;
  readonly AI_PROVIDER?: string;
  readonly AI_MODEL?: string;
  readonly AI_ENABLED?: string;
  readonly ENVIRONMENT?: string;

  // --- secrets (wrangler secret put) ---
  readonly SUPABASE_URL?: string;
  readonly SUPABASE_ANON_KEY?: string;
  /** Bypasses RLS. Confined to the admin and system paths. Never sent to a client. */
  readonly SUPABASE_SERVICE_ROLE_KEY?: string;
  /**
   * Only needed by a legacy project that signs tokens with HS256. Projects
   * created today publish an asymmetric JWKS and verify without it. Leaving it
   * unset means an HS256 token is refused, which is the safe default.
   */
  readonly SUPABASE_JWT_SECRET?: string;
  readonly GEMINI_API_KEY?: string;
  readonly VAPID_PUBLIC_KEY?: string;
  readonly VAPID_PRIVATE_KEY?: string;
  readonly VAPID_SUBJECT?: string;
}

export interface Capabilities {
  /** Supabase is reachable and both keys are present. Without this nothing works. */
  readonly database: boolean;
  /** An AI provider is configured AND enabled. */
  readonly ai: boolean;
  /** All three VAPID values are present. */
  readonly push: boolean;
}

export interface Config {
  readonly appName: string;
  readonly timezone: string;
  readonly environment: 'development' | 'production';
  readonly isProduction: boolean;
  readonly aiProvider: string;
  readonly aiModel: string;
  readonly capabilities: Capabilities;
}

function present(value: string | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function readConfig(env: Env): Config {
  const environment = env.ENVIRONMENT === 'development' ? 'development' : 'production';

  const database = present(env.SUPABASE_URL) && present(env.SUPABASE_ANON_KEY);

  // A provider is only usable when its key is present AND the operator has not
  // turned it off. `AI_ENABLED=false` is the documented kill switch for the day a
  // free quota runs out and the school would rather see the manual editor.
  const aiEnabled = env.AI_ENABLED !== 'false';
  const ai = aiEnabled && present(env.GEMINI_API_KEY);

  // Partial VAPID configuration is treated as unconfigured rather than as a
  // runtime error at send time.
  const push =
    present(env.VAPID_PUBLIC_KEY) && present(env.VAPID_PRIVATE_KEY) && present(env.VAPID_SUBJECT);

  return {
    appName: env.APP_NAME?.trim() || 'LessonWell',
    timezone: env.SCHOOL_TIMEZONE?.trim() || 'Asia/Kolkata',
    environment,
    isProduction: environment === 'production',
    aiProvider: env.AI_PROVIDER?.trim() || 'gemini',
    aiModel: env.AI_MODEL?.trim() || 'gemini-2.5-flash',
    capabilities: { database, ai, push },
  };
}

/**
 * Startup validation. Returns the problems rather than throwing, so the Worker can
 * answer /api/health with a useful diagnosis instead of a 500 with no explanation.
 * The messages name which variable is missing but never echo any value.
 */
export function configProblems(env: Env): string[] {
  const problems: string[] = [];
  if (!present(env.SUPABASE_URL)) problems.push('SUPABASE_URL is not set');
  if (!present(env.SUPABASE_ANON_KEY)) problems.push('SUPABASE_ANON_KEY is not set');
  if (!present(env.SUPABASE_SERVICE_ROLE_KEY)) {
    problems.push('SUPABASE_SERVICE_ROLE_KEY is not set (admin and scheduled tasks disabled)');
  }
  if (present(env.SUPABASE_URL)) {
    try {
      const url = new URL(env.SUPABASE_URL);
      if (url.protocol !== 'https:') problems.push('SUPABASE_URL must be https');
    } catch {
      problems.push('SUPABASE_URL is not a valid URL');
    }
  }
  return problems;
}
