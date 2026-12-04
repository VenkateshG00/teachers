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
 *
 * Step 2 may make at most TWO provider calls and still writes exactly ONE usage
 * row, because the retry is part of the same reservation. The retry is either to
 * the next key of the same provider (`groqKeyChain`) or to a different provider
 * (`choice.fallbackProvider`), never both -- see the comments at each.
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
 * Which Groq key a call used. A NAME, never a value: this is what reaches the
 * log, and `worker/log.ts` has no field that could carry a key even by mistake.
 */
export type AiKeyRef = 'teacher' | 'primary' | 'fallback';

export interface AiKeyChoice {
  readonly ref: AiKeyRef;
  readonly key: string;
}

/**
 * The Groq keys to try, in order. THE ORDER IS THE FEATURE:
 *
 *   1. `teacher`  — the teacher's own key, already decrypted by the caller and
 *                   passed in as a parameter. This module never reads it from
 *                   the database, and it is deliberately NOT part of
 *                   `WorkspaceAiChoice`: that is workspace configuration a
 *                   Super Admin sets, this is one person's own credential.
 *   2. `primary`  — `GROQ_API_KEY`, the platform key, as before this change.
 *   3. `fallback` — `GROQ_API_KEY_FALLBACK`, a second platform key. OPTIONAL:
 *                   when it is unset the chain simply has one entry fewer, and
 *                   nothing about the request changes. A deployment without it
 *                   behaves exactly as it does today.
 *
 * DECISION — a failed teacher key DOES fall back to the platform's keys.
 *
 * The argument against is real: a teacher's key failing and the school's key
 * answering means the school quietly spends its free-tier allowance on work the
 * teacher offered to pay for. What settles it is that the spend is already
 * bounded somewhere else. One request holds exactly one reservation from
 * `app_ai_reserve` and writes exactly one `ai_usage` row whichever key answers,
 * so a teacher with a dead key cannot consume more of the school's allowance
 * than the same teacher with no key at all — their per-teacher daily limit is
 * unchanged. Against that, failing closed would make setting a personal key
 * strictly WORSE than not setting one: a key that expires overnight would turn
 * every generation into `ai_unavailable` until the teacher noticed, with their
 * quota spent on each failure. An opt-in boost should not become a new way for
 * the assistant to break.
 *
 * This is a policy call, not a technical constraint. To reverse it, return only
 * the teacher's entry when one is given; everything else here still works.
 */
export function groqKeyChain(env: Env, teacherKey?: string): AiKeyChoice[] {
  const chain: AiKeyChoice[] = [];
  const teacher = teacherKey?.trim();
  if (teacher) chain.push({ ref: 'teacher', key: teacher });
  if (env.GROQ_API_KEY) chain.push({ ref: 'primary', key: env.GROQ_API_KEY });
  if (env.GROQ_API_KEY_FALLBACK) chain.push({ ref: 'fallback', key: env.GROQ_API_KEY_FALLBACK });
  return chain;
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
/**
 * Is this failure worth trying the NEXT KEY in the chain?
 *
 * Narrower than `worthFailingOverFor`, which answers a different question --
 * whether to try another PROVIDER. Every key here is Groq, so the answer turns
 * on what a different key can actually fix, and that depends on WHICH key just
 * failed.
 *
 *   - **A refused key (401/403)** is the one failure a different key always
 *     fixes: revoked, rotated, mistyped, or pasted from the wrong account.
 *     Rotate from any key.
 *
 *   - **A spent limit (429)** depends on whose limit it was. Groq meters per
 *     ORGANISATION, so:
 *       · from the PLATFORM's key, the fallback is a separate Groq account
 *         with its own limit, so rotating genuinely buys capacity. Rotate.
 *       · from a TEACHER's key, it is their own allowance that ran out.
 *         Falling through to the school's key would quietly turn "bring your
 *         own capacity" into "spend mine, then spend the school's" -- the
 *         opposite of why they added it. They are told instead. Do not rotate.
 *
 *   - **Everything else** -- `timeout`, `invalid_output`, a 4xx that is not an
 *     auth refusal, and Groq's own 5xx -- is not key-specific. A second key
 *     fails the same way, and a timeout may still be running on the first.
 *
 * @param from which key produced the failure
 */
export function worthRotatingKeyFor(outcome: AiOutcome, from: AiKeyRef): boolean {
  if (outcome.status === 'error') {
    return outcome.reason === 'http_401' || outcome.reason === 'http_403';
  }
  // The teacher's own allowance is theirs to run out of.
  if (outcome.status === 'quota') return from !== 'teacher';
  return false;
}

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
  /**
   * The Groq key to use instead of `GROQ_API_KEY`, chosen by `groqKeyChain`.
   * A VALUE passed down one call, not a capability: the provider it reaches is
   * still a function from a bounded request to validated JSON (see
   * worker/ai/provider.ts). Ignored by every non-Groq provider, because a Groq
   * key is meaningless to them.
   */
  groqKey?: string,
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
    case 'groq': {
      // A teacher's own key counts as configuration for this one request, so a
      // deployment whose platform key is missing can still serve the teacher
      // who brought one.
      const key = groqKey?.trim() || env.GROQ_API_KEY;
      if (!key) {
        throw new ApiError('feature_not_configured', { detail: 'groq selected but no key' });
      }
      return createGroqProvider(key, model, effort ?? undefined);
    }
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
  /**
   * Null when the request reserved nothing, i.e. a replay. See
   * `quotaFromReserve` for why that is not the same as a quota of zero.
   */
  readonly quota: QuotaSnapshot | null;
}

/**
 * What a caller may believe about their allowance, given what the reservation
 * actually did.
 *
 * THE BUG THIS FIXES, which was visible on a real screen. `app_ai_reserve`
 * hardcodes `0, 0, 0, 0` on its `replay` branch (migration 0005, repeated in
 * 0018) because a replay reserves nothing -- there is no new count to report.
 * Those zeros were passed to the client as a quota, and
 * `src/screens/Assistant.tsx` computes `teacherUsed >= teacherLimit`, which
 * `0 >= 0` satisfies. So after any replayed answer -- a refreshed tab, a
 * double-submitted form, a retried request -- the teacher was told "0 of 0 AI
 * requests left today" and the Assistant was disabled until they reloaded the
 * page. Their real allowance was untouched.
 *
 * `null`, not the real numbers. Returning the truth would mean a second query
 * on every replay, and "I am not telling you" is both cheaper and more
 * accurate: the client keeps the figure it already had, which is still correct
 * because a replay spent nothing. Every client site already guards on the
 * field being present.
 *
 * Not fixed in SQL, deliberately. `app_ai_reserve` runs inside a per-workspace
 * advisory lock and is the one function standing between two concurrent
 * requests and a double-spent free quota; replacing 150 lines of it to change
 * four literals is the wrong risk. The zeros are honest at that layer -- it
 * reserved nothing -- and this is the boundary where they stopped being honest.
 */
export function quotaFromReserve(
  decision: string,
  snapshot: QuotaSnapshot,
): QuotaSnapshot | null {
  return decision === 'replay' ? null : snapshot;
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
  /**
   * The teacher's own Groq key, ALREADY DECRYPTED by the caller. Optional.
   *
   * It arrives as a parameter on purpose: this module does not read it from the
   * database, does not store it, and never logs it -- not even truncated. Only
   * the NAME of the key that answered is logged (`teacher` / `primary` /
   * `fallback`). See `groqKeyChain`.
   */
  readonly apiKeyOverride?: string;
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
      // The quota is withheld rather than reported as zero; see
      // `quotaFromReserve`.
      return { data: row.response, replayed: true, quota: quotaFromReserve(row.decision, quota) };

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

  /*
   * Teacher key, then platform primary, then platform fallback. The chain is
   * Groq-only; `resolveProvider` ignores `groqKey` for any other provider, and
   * `usingKeyChain` below is what stops us reporting a key name that had no
   * part in the call.
   */
  const keyChain = groqKeyChain(env, options.apiKeyOverride);
  const firstKey = keyChain[0];
  let provider = resolveProvider(env, config, choice, firstKey?.key);
  const usingKeyChain = provider.name === 'groq' && firstKey !== undefined;
  let keyRef: AiKeyRef | undefined = usingKeyChain ? firstKey?.ref : undefined;
  let outcome = await provider.generate(options.aiRequest);

  /*
   * One retry attempt, to the NEXT KEY of the same provider.
   *
   * The retry budget for a request is one attempt in total, for the reasons
   * given under the provider failover below -- a teacher is waiting, and a chain
   * of attempts can burn several limits on one bad afternoon. The key chain gets
   * first claim on that one attempt: it is the same provider, the same model and
   * the same request, so it is the cheapest retry available and the only one
   * that cannot change the shape of the answer.
   *
   * No second reservation and no second usage row. This is still the one logical
   * request reserved above -- `app_ai_complete` is called exactly once, below,
   * with whichever key's outcome stands -- so a key rotation never charges the
   * teacher's daily quota twice. Same rule as the provider failover, same shape.
   *
   * `worthRotatingKeyFor` decides, and it depends on WHICH key failed: a
   * refused key always rotates, a spent limit rotates only when it was the
   * platform's (whose fallback is a separate Groq account with its own limit)
   * and never when it was the teacher's. See that function.
   */
  const nextKey = usingKeyChain ? keyChain[1] : undefined;
  let retried = false;
  if (nextKey && keyRef && worthRotatingKeyFor(outcome, keyRef)) {
    retried = true;
    // Key NAMES only. `note` is developer-written text and these refs come from
    // our own union, never from a request; a key value is never logged at all.
    log.warn({
      code: 'ai.key_failover',
      aiProvider: provider.name,
      aiStatus: outcome.status,
      note: `ai key ${keyRef ?? 'unknown'} -> ${nextKey.ref}`,
    });
    try {
      const retryProvider = resolveProvider(env, config, choice, nextKey.key);
      const second = await retryProvider.generate(options.aiRequest);
      // Keep the better outcome, as with the provider failover: if the second
      // key also fails the teacher sees the FIRST failure, which is the one that
      // describes the key they or their school configured.
      if (second.status === 'ok') {
        provider = retryProvider;
        keyRef = nextKey.ref;
        outcome = second;
      }
    } catch {
      // A misconfigured second key must not turn a clean "limit reached" into an
      // internal error. The original outcome stands.
      log.warn({ code: 'ai.key_failover_unavailable' });
    }
  }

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
  /*
   * A teacher's OWN spent allowance must not fall through to the school --
   * here as well as in the key chain.
   *
   * `worthRotatingKeyFor` already refuses to rotate a teacher's 429 onto the
   * platform's Groq key. That left a hole one layer down: declining to rotate
   * leaves `retried` false, and `worthFailingOverFor` returns true for a
   * quota outcome, so the request fell over to the workspace's FALLBACK
   * PROVIDER instead -- the school's Gemini key, on the school's free tier,
   * with nothing in the log to say whose limit had actually run out.
   *
   * The invariant is about whose allowance is spent, not about which vendor,
   * so it has to be enforced on both paths.
   */
  const teacherOwnLimitSpent = keyRef === 'teacher' && outcome.status === 'quota';
  if (
    // The one retry attempt is already spent on another key of this provider.
    !retried &&
    !teacherOwnLimitSpent &&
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
    // Which key answered, by name. Never the key itself.
    ...(keyRef ? { note: `ai key ${keyRef}` } : {}),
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
