/**
 * AI orchestration: reserve quota, call the provider, record the outcome.
 *
 * The sequence matters and is the whole point of this module:
 *
 *   1. RESERVE  — `app_ai_reserve` runs in Postgres under a per-workspace lock. It
 *                 returns `replay` for a repeated idempotency key, `in_flight` for a
 *                 double submission, a quota verdict, or `allowed` with a pending
 *                 request row. Two concurrent requests cannot both pass a limit,
 *                 because the counting happens inside the lock.
 *   2. CALL     — the provider runs with a hard timeout and no authority.
 *   3. COMPLETE — `app_ai_complete` stores the response for replay and writes the
 *                 usage row. A usage row is written for EVERY terminal outcome,
 *                 including a timeout or invalid output, so those do count
 *                 against the daily allowance. That is deliberate: the provider
 *                 was called and a free tier counts the call, so pretending
 *                 otherwise would let a flaky run exceed the real limit.
 *                 `tests/integration/quota.test.ts` pins this behaviour.
 *
 * A failure between 2 and 3 leaves a `pending` row, which expires after 24 hours and
 * is swept by `app_prune_ephemeral`. That is deliberately fail-closed: the cost of a
 * rare lost slot is one unusable retry, versus double-spending a 20-a-day free quota.
 */

import { ApiError } from '../../shared/errors.js';
import { availableAiProviders } from '../env.js';
import type { Config, Env } from '../env.js';
import type { Logger } from '../log.js';
import type { Principal } from '../auth.js';
import type { AiProviderName } from '../../shared/constants.js';
import { serviceClient } from '../supabase.js';
import { todayInZone } from '../../shared/time.js';
import { createGeminiProvider } from './gemini.js';
import { createGroqProvider } from './groq.js';
import type { AiOutcome, AiProvider, AiRequest } from './provider.js';

/** The adapter default when no model is pinned. Mirrors worker/env.ts. */
function defaultModelFor(provider: string): string {
  return provider === 'groq' ? 'openai/gpt-oss-120b' : 'gemini-2.5-flash';
}

/** What a workspace has chosen, as stored by migrations 0012 and 0013. */
export interface WorkspaceAiChoice {
  readonly provider?: string | null;
  readonly model?: string | null;
  readonly reasoningEffort?: 'low' | 'medium' | 'high' | null;
  readonly fallbackProvider?: string | null;
}

/**
 * Whether a failed outcome is worth trying the other provider for.
 *
 * TRUE for a spent limit, a refused key, and the provider's own faults: a
 * second provider genuinely might answer.
 *
 * FALSE for everything else, and that half matters more. A 400 or 422 means OUR
 * request was wrong, so the fallback would fail identically — it would just
 * cost a second call and double the latency before showing the same error. A
 * timeout is excluded for a different reason: the request may still be running
 * at the first provider, and on a free tier its tokens are already spent.
 * `invalid_output` is excluded because the model answered and we rejected it;
 * asking a different model to produce the same JSON is a quality retry, not
 * failover, and the teacher should decide whether to spend that.
 */
export function worthFailingOverFor(outcome: AiOutcome): boolean {
  if (outcome.status === 'quota') return true;
  if (outcome.status !== 'error') return false;
  return (
    outcome.reason === 'http_401' ||
    outcome.reason === 'http_403' ||
    outcome.reason === 'http_500' ||
    outcome.reason === 'http_502' ||
    outcome.reason === 'http_503'
  );
}

/**
 * The provider for this request.
 *
 * Precedence is workspace setting first, deployment config second. The admin
 * screen is the place a school changes this (the owner asked for it there), and
 * a deploy-time variable is only the fallback for a workspace that has never
 * chosen -- which is why every override is `?? config...` rather than a merge.
 *
 * A model is NOT inherited across a provider change: pinning `gemini-2.5-flash`
 * and then switching to Groq must not send Gemini's model name to Groq. So a
 * workspace model only applies when the workspace also chose the provider it
 * was pinned under; otherwise the adapter's own default for the chosen provider
 * is used.
 */
export function resolveProvider(
  env: Env,
  config: Config,
  choice: WorkspaceAiChoice = {},
): AiProvider {
  if (!config.capabilities.ai) {
    throw new ApiError('feature_not_configured', { detail: 'no ai provider configured' });
  }

  const provider = choice.provider?.trim() || config.aiProvider;
  const usingWorkspaceProvider = Boolean(choice.provider?.trim());
  const model =
    (usingWorkspaceProvider ? choice.model?.trim() : undefined) ||
    (usingWorkspaceProvider ? defaultModelFor(provider) : config.aiModel);
  const effort = choice.reasoningEffort ?? config.aiReasoningEffort;

  switch (provider) {
    case 'gemini':
      if (!env.GEMINI_API_KEY) {
        throw new ApiError('feature_not_configured', { detail: 'gemini selected but no key' });
      }
      return createGeminiProvider(env.GEMINI_API_KEY, model);
    case 'groq':
      if (!env.GROQ_API_KEY) {
        throw new ApiError('feature_not_configured', { detail: 'groq selected but no key' });
      }
      return createGroqProvider(env.GROQ_API_KEY, model, effort ?? undefined);
    default:
      // A provider named in settings but not implemented is a configuration
      // error, not a silent fallback to a different (possibly paid) provider.
      throw new ApiError('feature_not_configured', {
        detail: `unknown ai provider ${provider}`,
      });
  }
}

/**
 * SHA-256 of the canonical request, so a key reused with different content is
 * caught rather than silently replaying the wrong answer.
 *
 * Keys are sorted at every depth by rebuilding the value, NOT by passing a key
 * array to JSON.stringify — that argument is a replacer, which filters
 * properties at every level instead of ordering them, and would collapse two
 * genuinely different nested requests onto the same hash.
 */
function canonicalise(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalise);
  if (value === null || typeof value !== 'object') return value;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return Object.fromEntries(entries.map(([k, v]) => [k, canonicalise(v)]));
}

export async function hashRequest(value: unknown): Promise<string> {
  const canonical = JSON.stringify(canonicalise(value));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

interface ReserveRow {
  decision:
    | 'allowed'
    | 'replay'
    | 'in_flight'
    | 'teacher_quota'
    | 'workspace_quota'
    | 'key_reused';
  request_id: string | null;
  response: unknown;
  teacher_used: number;
  teacher_limit: number;
  workspace_used: number;
  workspace_limit: number;
}

export interface QuotaSnapshot {
  readonly teacherUsed: number;
  readonly teacherLimit: number;
  readonly workspaceUsed: number;
  readonly workspaceLimit: number;
}

export interface AiRunResult {
  readonly data: unknown;
  readonly replayed: boolean;
  readonly quota: QuotaSnapshot;
}

export interface RunOptions {
  readonly principal: Principal;
  readonly env: Env;
  readonly config: Config;
  readonly log: Logger;
  readonly mode: string;
  readonly idempotencyKey: string;
  /** Everything that defines this request, for the idempotency hash. */
  readonly requestFingerprint: unknown;
  readonly aiRequest: AiRequest;
  /** Re-validates the provider's JSON. Throwing here means the output is unusable. */
  readonly validate: (data: unknown) => unknown;
}

export async function runAiRequest(options: RunOptions): Promise<AiRunResult> {
  const { principal, env, config, log, mode, idempotencyKey } = options;
  const db = serviceClient(env);
  const today = todayInZone(config.timezone);
  const requestHash = await hashRequest(options.requestFingerprint);

  // --- 1. Reserve -----------------------------------------------------------
  const reserved = await db.rpc<ReserveRow[]>('app_ai_reserve', {
    p_workspace: principal.membership.workspaceId,
    p_user: principal.user.userId,
    p_idempotency_key: idempotencyKey,
    p_request_hash: requestHash,
    p_today: today,
  });

  const row = reserved[0];
  if (!row) throw new ApiError('internal_error', { detail: 'reserve returned no row' });

  const quota: QuotaSnapshot = {
    teacherUsed: row.teacher_used,
    teacherLimit: row.teacher_limit,
    workspaceUsed: row.workspace_used,
    workspaceLimit: row.workspace_limit,
  };

  log.info({
    aiMode: mode,
    quotaDecision: row.decision,
    teacherUsed: quota.teacherUsed,
    teacherLimit: quota.teacherLimit,
    workspaceUsed: quota.workspaceUsed,
    workspaceLimit: quota.workspaceLimit,
  });

  switch (row.decision) {
    case 'replay':
      // The same submission, answered before. Costs nothing and returns the
      // identical draft, so a refreshed tab does not produce a second lesson.
      return { data: row.response, replayed: true, quota };

    case 'in_flight':
      throw new ApiError('conflict', { detail: 'the same request is already running' });

    case 'key_reused':
      throw new ApiError('invalid_request', {
        fields: { idempotencyKey: 'This key was already used for a different request.' },
      });

    case 'teacher_quota':
    case 'workspace_quota':
      throw new ApiError('ai_quota_exhausted', { detail: row.decision });

    case 'allowed':
      break;

    default:
      throw new ApiError('internal_error', { detail: `unknown decision ${String(row.decision)}` });
  }

  const requestId = row.request_id;
  if (!requestId) throw new ApiError('internal_error', { detail: 'no request id reserved' });

  // --- 2. Call --------------------------------------------------------------
  /*
   * One extra read, deliberately. The provider is a workspace setting now, so a
   * Super Admin switching it must take effect on the next request rather than
   * at the next deploy. The cost is one indexed primary-key select against a
   * call that already takes seconds.
   */
  let choice: WorkspaceAiChoice = {};
  try {
    const [row] = await db.select<{
      ai_provider: string | null;
      ai_model: string | null;
      ai_reasoning_effort: 'low' | 'medium' | 'high' | null;
      ai_fallback_provider: string | null;
    }>('workspaces', {
      select: 'ai_provider,ai_model,ai_reasoning_effort,ai_fallback_provider',
      filters: [['id', 'eq', principal.membership.workspaceId]],
      limit: 1,
    });
    if (row) {
      choice = {
        provider: row.ai_provider,
        model: row.ai_model,
        reasoningEffort: row.ai_reasoning_effort,
        fallbackProvider: row.ai_fallback_provider,
      };
    }
  } catch {
    /*
     * Falling back to the deployment default is better than failing a
     * generation the teacher has already spent a unit of quota on.
     *
     * The error itself is NOT logged: `LogFields` has no free-text field on
     * purpose, and a PostgREST error can carry row content.
     */
    log.warn({ code: 'ai.provider_settings_unreadable' });
  }

  let provider = resolveProvider(env, config, choice);
  let outcome = await provider.generate(options.aiRequest);

  /*
   * One failover attempt, to a DIFFERENT provider.
   *
   * No second quota reservation: this is still one logical request, already
   * reserved above, and charging a teacher twice because their school's first
   * provider was exhausted would be absurd. The idempotency key is unchanged
   * too, so a client retry still replays rather than re-spending.
   *
   * Only one attempt, and never back to the provider just tried. A chain would
   * let a single teacher's one request burn several providers' limits on a bad
   * afternoon, and the time budget matters as well -- a Worker request a teacher
   * is waiting on cannot keep trying.
   */
  const fallbackName = choice.fallbackProvider?.trim();
  if (
    fallbackName &&
    fallbackName !== provider.name &&
    worthFailingOverFor(outcome) &&
    availableAiProviders(env).includes(fallbackName as AiProviderName)
  ) {
    // Typed fields, so this cannot carry prompt text or a key: `LogFields` has
    // no free-text member by design.
    log.warn({
      code: 'ai.failover',
      aiProvider: provider.name,
      aiFallbackProvider: fallbackName,
      aiStatus: outcome.status,
    });
    try {
      const fallback = resolveProvider(env, config, {
        provider: fallbackName,
        // A model pinned for the first provider is meaningless to the second,
        // and sending it would fail with a 404 that looks like the fallback
        // itself being broken.
        model: null,
        reasoningEffort: choice.reasoningEffort,
      });
      const second = await fallback.generate(options.aiRequest);
      // Keep the better outcome. If the fallback also fails, the teacher should
      // see the FIRST provider's reason -- that is the one they configured.
      if (second.status === 'ok') {
        provider = fallback;
        outcome = second;
      }
    } catch {
      // A misconfigured fallback must not turn a clean "limit reached" into an
      // internal error. The original outcome stands.
      log.warn({ code: 'ai.failover_unavailable' });
    }
  }

  const finish = async (
    status: 'ok' | 'invalid_output' | 'timeout' | 'error',
    response: unknown,
    latencyMs: number,
    inputTokens = 0,
    outputTokens = 0,
  ): Promise<void> => {
    try {
      await db.rpc('app_ai_complete', {
        p_request_id: requestId,
        p_status: status,
        p_response: response ?? null,
        p_mode: mode,
        p_model: provider.model,
        p_latency_ms: latencyMs,
        p_input_tokens: inputTokens,
        p_output_tokens: outputTokens,
        p_today: today,
      });
    } catch (error) {
      // Recording the outcome must never turn a successful generation into a
      // failed request for the teacher.
      log.exception({ aiMode: mode, note: 'ai_complete failed' }, error);
    }
  };

  log.info({
    aiProvider: provider.name,
    aiModel: provider.model,
    aiMode: mode,
    aiStatus: outcome.status,
    aiLatencyMs: outcome.latencyMs,
  });

  if (outcome.status === 'timeout') {
    await finish('timeout', null, outcome.latencyMs);
    throw new ApiError('ai_timeout');
  }
  if (outcome.status === 'quota') {
    // The provider's own daily cap, which can bite before ours does.
    await finish('error', null, outcome.latencyMs);
    /*
     * The PROVIDER refused, not our own ledger. On Groq's free tier a 429 is
     * usually the 8,000-tokens-per-minute organisation ceiling, which clears
     * in a minute -- so this must not say "daily limit reached".
     */
    throw new ApiError('ai_busy', { detail: 'provider returned 429' });
  }
  if (outcome.status === 'error') {
    await finish('error', null, outcome.latencyMs);
    throw new ApiError('ai_unavailable', { detail: outcome.reason });
  }
  if (outcome.status === 'invalid_output') {
    await finish('invalid_output', null, outcome.latencyMs);
    throw new ApiError('ai_invalid_output', { detail: outcome.reason });
  }

  // --- 3. Validate and complete --------------------------------------------
  let validated: unknown;
  try {
    validated = options.validate(outcome.data);
  } catch (error) {
    await finish('invalid_output', null, outcome.latencyMs, outcome.usage.inputTokens, outcome.usage.outputTokens);
    if (error instanceof ApiError) throw error;
    throw new ApiError('ai_invalid_output', { detail: 'schema validation failed' });
  }

  await finish(
    'ok',
    validated,
    outcome.latencyMs,
    outcome.usage.inputTokens,
    outcome.usage.outputTokens,
  );

  return {
    data: validated,
    replayed: false,
    // The reservation consumed one unit, so report the post-call figure.
    quota: { ...quota, teacherUsed: quota.teacherUsed + 1, workspaceUsed: quota.workspaceUsed + 1 },
  };
}

/**
 * Today's usage, for the quota banner.
 *
 * Uses the service role because it also reports the WORKSPACE total, which a
 * teacher's own token cannot see under RLS. Both queries are scoped to the
 * caller's workspace, and the teacher figure to the caller's own id.
 */
export async function readQuota(
  principal: Principal,
  env: Env,
  config: Config,
): Promise<QuotaSnapshot> {
  const db = serviceClient(env);
  const today = todayInZone(config.timezone);

  const [workspace] = await db.select<{
    ai_per_teacher_per_day: number;
    ai_per_workspace_per_day: number;
  }>('workspaces', {
    select: 'ai_per_teacher_per_day,ai_per_workspace_per_day',
    filters: [['id', 'eq', principal.membership.workspaceId]],
    limit: 1,
  });

  const mine = await db.select<{ id: string }>('ai_usage', {
    select: 'id',
    filters: [
      ['workspace_id', 'eq', principal.membership.workspaceId],
      ['user_id', 'eq', principal.user.userId],
      ['used_on', 'eq', today],
    ],
    limit: 1000,
  });

  const all = await db.select<{ id: string }>('ai_usage', {
    select: 'id',
    filters: [
      ['workspace_id', 'eq', principal.membership.workspaceId],
      ['used_on', 'eq', today],
    ],
    limit: 5000,
  });

  return {
    teacherUsed: mine.length,
    teacherLimit: workspace?.ai_per_teacher_per_day ?? 0,
    workspaceUsed: all.length,
    workspaceLimit: workspace?.ai_per_workspace_per_day ?? 0,
  };
}
