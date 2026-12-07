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

import { AI_PROVIDERS } from '../shared/constants.js';
import type { AiProviderName } from '../shared/constants.js';
import { NVIDIA_CHAT_MODEL, NVIDIA_CHAT_URL } from './ai/nvidia.js';

export interface Env {
  // Static assets, bound in wrangler.jsonc.
  readonly ASSETS: Fetcher;

  // --- vars (public, non-secret) ---
  readonly APP_NAME?: string;
  readonly SCHOOL_TIMEZONE?: string;
  readonly AI_PROVIDER?: string;
  readonly AI_MODEL?: string;
  readonly AI_ENABLED?: string;
  /** Groq reasoning models only: 'low' | 'medium' | 'high'. See worker/ai/groq.ts. */
  readonly AI_REASONING_EFFORT?: string;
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
  readonly NVIDIA_API_KEY?: string;
  readonly NVIDIA_PRODUCTION_CHAT_URL?: string;
  readonly NVIDIA_PRODUCTION_MODEL?: string;
  readonly NVIDIA_PRODUCTION_API_KEY?: string;
  /**
   * GroqCloud. Has a free tier. NOT xAI's Grok, which is a different company
   * and has none — the names differ by one letter and the difference decides
   * whether this project still costs nothing to run. See worker/ai/groq.ts.
   */
  readonly GROQ_API_KEY?: string;
  /**
   * A SECOND Groq key for the platform, tried when the first fails in a way
   * worth retrying.
   *
   * What it buys, stated honestly because it is easy to assume otherwise:
   * Groq meters per ORGANISATION, so a second key cut from the same Groq
   * account shares one rate limit and adds no capacity at all. It buys
   * RESILIENCE -- a key that has been revoked, rotated or is erroring stops
   * taking the school's AI down with it. Capacity only increases if a teacher
   * brings a key from their own Groq account, which is what
   * `teacher_ai_keys` is for.
   *
   * Optional. Absent simply means the chain has one platform key.
   */
  readonly GROQ_API_KEY_FALLBACK?: string;
  /**
   * Encrypts a teacher's own provider key before it is stored.
   *
   * The plaintext never reaches Postgres: `worker/crypto.ts` seals it with
   * AES-GCM under this secret and only the ciphertext and IV are written. So a
   * leaked database -- or a leaked backup, which is the likelier one -- yields
   * nothing usable without a secret that lives only in the Worker. That is
   * CLAUDE.md rule 5 applied to a credential the teacher owns rather than one
   * the school does.
   *
   * Rotating it makes every stored teacher key undecryptable; they would each
   * have to paste theirs again. There is no key-rotation path today, which is
   * a deliberate omission for two users, not an oversight.
   */
  readonly AI_KEY_SECRET?: string;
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
  /** Groq reasoning models only; undefined means use the provider's default. */
  readonly aiReasoningEffort?: 'low' | 'medium' | 'high';
  readonly aiModel: string;
  readonly capabilities: Capabilities;
}

function present(value: string | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Which providers this deployment can actually serve: an adapter exists AND its
 * key is present.
 *
 * Needed because the admin screen must not offer a choice that cannot work. The
 * provider lives in the database and the keys live in Worker secrets, so the
 * two can disagree — a school could pick Gemini on a deployment where only the
 * Groq key is set. Answering "which are available" from the Worker is what
 * keeps that from becoming a button that always fails.
 *
 * Returns names only. It must never return, or hint at, a key.
 */
export function availableAiProviders(env: Env): AiProviderName[] {
  const available: AiProviderName[] = [];
  for (const name of AI_PROVIDERS) {
    const key = name === 'groq' ? env.GROQ_API_KEY : env.GEMINI_API_KEY;
    if (present(key)) available.push(name);
  }
  return available;
}

/**
 * NVIDIA Build's hosted trial is for internal evaluation. Keep the choice
 * isolated from production credentials even if somebody adds a trial key there.
 */
export function nvidiaChatTrialEnabled(env: Env): boolean {
  return env.ENVIRONMENT === 'development' && env.AI_ENABLED !== 'false';
}

export function nvidiaChatTrialKey(env: Env): string | undefined {
  if (!nvidiaChatTrialEnabled(env)) return undefined;
  return env.NVIDIA_API_KEY?.trim() || undefined;
}

/** Production credentials have their own binding and never fall through to a trial key. */
export function nvidiaProductionConfig(env: Env) {
  if (env.AI_ENABLED === 'false') return undefined;
  const apiKey = env.NVIDIA_PRODUCTION_API_KEY?.trim();
  const model = env.NVIDIA_PRODUCTION_MODEL?.trim();
  const endpoint = env.NVIDIA_PRODUCTION_CHAT_URL?.trim();
  if (!model || !endpoint) return undefined;

  try {
    const url = new URL(endpoint);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return undefined;
    return { apiKey, model, endpoint: url.href };
  } catch {
    return undefined;
  }
}

/**
 * Personal keys are checked against the school's HTTPS endpoint. The public
 * Build hostname cannot establish that a teacher key is entitled to production.
 */
export function nvidiaPersonalConnection(env: Env) {
  const production = nvidiaProductionConfig(env);
  if (production) {
    if (new URL(production.endpoint).hostname === new URL(NVIDIA_CHAT_URL).hostname) return undefined;
    return { endpoint: production.endpoint, model: production.model, trial: false } as const;
  }
  if (nvidiaChatTrialEnabled(env)) {
    return {
      endpoint: NVIDIA_CHAT_URL,
      model: NVIDIA_CHAT_MODEL,
      trial: true,
    } as const;
  }
  return undefined;
}

export function readConfig(env: Env): Config {
  const environment = env.ENVIRONMENT === 'development' ? 'development' : 'production';

  const database = present(env.SUPABASE_URL) && present(env.SUPABASE_ANON_KEY);

  // A provider is only usable when its key is present AND the operator has not
  // turned it off. `AI_ENABLED=false` is the documented kill switch for the day a
  // free quota runs out and the school would rather see the manual editor.
  const aiEnabled = env.AI_ENABLED !== 'false';
  /*
   * The key must match the SELECTED provider. Checking "any key is present"
   * would report the assistant as available while `resolveProvider` throws on
   * every request, which is worse than reporting it off: the UI would offer a
   * button that always fails.
   */
  const provider = env.AI_PROVIDER?.trim() || 'gemini';
  const rawEffort = env.AI_REASONING_EFFORT?.trim();
  // An unrecognised value is ignored rather than sent on, so a typo degrades to
  // the provider default instead of a 400 on every AI request.
  const reasoningEffort =
    rawEffort === 'low' || rawEffort === 'medium' || rawEffort === 'high' ? rawEffort : undefined;

  const providerKeyPresent =
    provider === 'groq' ? present(env.GROQ_API_KEY) : present(env.GEMINI_API_KEY);
  const ai = aiEnabled && providerKeyPresent;

  // Partial VAPID configuration is treated as unconfigured rather than as a
  // runtime error at send time.
  const push =
    present(env.VAPID_PUBLIC_KEY) && present(env.VAPID_PRIVATE_KEY) && present(env.VAPID_SUBJECT);

  return {
    appName: env.APP_NAME?.trim() || 'LessonWell',
    timezone: env.SCHOOL_TIMEZONE?.trim() || 'Asia/Kolkata',
    environment,
    isProduction: environment === 'production',
    aiProvider: provider,
    /*
     * The default model must follow the provider, or selecting `groq` without
     * also setting AI_MODEL would send Gemini's model name to Groq and fail on
     * every call with an unhelpful 404. gpt-oss-120b is chosen because Groq
     * documents it as a PRODUCTION model that supports json_schema structured
     * output; the Llama models support only JSON-object mode, and the qwen one
     * is marked preview ("should not be used in production").
     */
    aiModel:
      env.AI_MODEL?.trim() ||
      (provider === 'groq' ? 'openai/gpt-oss-120b' : 'gemini-2.5-flash'),
    aiReasoningEffort: reasoningEffort,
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

  /*
   * A provider named with no key, or an unrecognised provider, is a silent
   * failure otherwise: the assistant reports itself off and nothing says why.
   * Surfaced here so /api/health names the missing variable.
   */
  const provider = env.AI_PROVIDER?.trim() || 'gemini';
  if (provider === 'groq') {
    if (!present(env.GROQ_API_KEY)) {
      problems.push('AI_PROVIDER is groq but GROQ_API_KEY is not set (assistant disabled)');
    }
  } else if (provider === 'gemini') {
    if (!present(env.GEMINI_API_KEY)) {
      problems.push('AI_PROVIDER is gemini but GEMINI_API_KEY is not set (assistant disabled)');
    }
  } else {
    problems.push(`AI_PROVIDER "${provider}" is not a provider this build implements`);
  }

  return problems;
}
