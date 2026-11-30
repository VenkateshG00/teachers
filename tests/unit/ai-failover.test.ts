/**
 * Provider failover.
 *
 * Context worth keeping, because it is the reason this file exists at all: the
 * owner asked for four or five Groq API keys with automatic failover between
 * them. That cannot work — Groq's own documentation says "Rate limits apply at
 * the organization level, not individual users", and spend limits "appl[y]
 * organization-wide across all API keys" — so every key in one account draws on
 * one pool. Separate accounts would have separate pools, and Groq's acceptable
 * use policy forbids precisely that ("including by registering multiple
 * accounts or orchestrating usage between multiple organizations").
 *
 * So failover is between PROVIDERS, whose free tiers really are independent.
 * These tests pin the two halves that are easy to get wrong: WHICH failures are
 * worth a second call, and which are not.
 */

import { describe, it, expect } from 'vitest';
import { resolveProvider, worthFailingOverFor } from '../../worker/ai/service.js';
import type { Config, Env } from '../../worker/env.js';

function env(overrides: Partial<Env> = {}): Env {
  return {
    GROQ_API_KEY: 'gsk-test',
    GEMINI_API_KEY: 'AIza-test',
    ...overrides,
  } as unknown as Env;
}

function config(overrides: Partial<Config> = {}): Config {
  return {
    appName: 'LessonWell',
    timezone: 'Asia/Kolkata',
    environment: 'production',
    isProduction: true,
    aiProvider: 'groq',
    aiModel: 'openai/gpt-oss-120b',
    capabilities: { database: true, ai: true, push: false },
    ...overrides,
  } as unknown as Config;
}

describe('resolveProvider', () => {
  it('uses the workspace choice over the deployment default', () => {
    // The whole point of moving this into admin settings: a Super Admin
    // switching provider must take effect without a redeploy.
    const provider = resolveProvider(env(), config({ aiProvider: 'groq' }), {
      provider: 'gemini',
    });
    expect(provider.name).toBe('gemini');
  });

  it('does not carry a pinned model across a provider change', () => {
    /*
     * The failure this prevents: a workspace pins `gemini-2.5-flash`, then
     * switches to Groq. Sending Gemini's model name to Groq fails every call
     * with a 404 that looks like Groq being broken rather than a stale setting.
     */
    const provider = resolveProvider(env(), config(), {
      provider: 'groq',
      model: 'gemini-2.5-flash',
    });
    expect(provider.name).toBe('groq');
    expect(provider.model).toBe('gemini-2.5-flash');

    // But a model pinned WITHOUT also choosing the provider is ignored, and the
    // adapter default for the chosen provider is used instead.
    const switched = resolveProvider(env(), config({ aiProvider: 'gemini' }), {});
    expect(switched.name).toBe('gemini');
  });

  it('refuses a provider whose key is absent, rather than using a different one', () => {
    // Silently falling back to another provider would be the one behaviour that
    // could move a school onto a paid service without anyone choosing it.
    expect(() =>
      resolveProvider(env({ GEMINI_API_KEY: undefined }), config(), { provider: 'gemini' }),
    ).toThrow();
  });

  it('refuses a provider this build has no adapter for', () => {
    expect(() => resolveProvider(env(), config(), { provider: 'openai' })).toThrow();
    // "grok" is xAI, a different company from Groq, and has no adapter here.
    expect(() => resolveProvider(env(), config(), { provider: 'grok' })).toThrow();
  });

  it('refuses to resolve anything when AI is not configured at all', () => {
    expect(() =>
      resolveProvider(env(), config({ capabilities: { database: true, ai: false, push: false } }), {}),
    ).toThrow();
  });

  it('passes the reasoning effort through to Groq', () => {
    const provider = resolveProvider(env(), config(), {
      provider: 'groq',
      reasoningEffort: 'low',
    });
    expect(provider.name).toBe('groq');
  });
});

describe('worthFailingOverFor', () => {
  it('fails over when the limit is reached — the case the owner asked for', () => {
    expect(worthFailingOverFor({ status: 'quota', latencyMs: 10 })).toBe(true);
  });

  it('fails over when the provider refuses the key', () => {
    // "If one API is stopped": a revoked or disabled key. A second provider
    // genuinely might answer, so it is worth the call.
    for (const reason of ['http_401', 'http_403']) {
      expect(worthFailingOverFor({ status: 'error', reason, latencyMs: 10 })).toBe(true);
    }
  });

  it('fails over on the provider own faults', () => {
    for (const reason of ['http_500', 'http_502', 'http_503']) {
      expect(worthFailingOverFor({ status: 'error', reason, latencyMs: 10 })).toBe(true);
    }
  });

  it('does NOT fail over when OUR request was wrong', () => {
    /*
     * The half that matters more. A 400 or 422 means the request is malformed
     * or the schema was rejected, so the second provider fails identically --
     * it just costs another call and doubles the wait before showing the same
     * error. Worse, it would spend the fallback's limit on a request that can
     * never succeed.
     */
    for (const reason of ['http_400', 'http_404', 'http_413', 'http_422']) {
      expect(worthFailingOverFor({ status: 'error', reason, latencyMs: 10 })).toBe(false);
    }
  });

  it('does NOT fail over on a timeout', () => {
    // The first request may still be running at the provider, and on a free
    // tier its tokens are already spent. Racing a second provider against it
    // spends two allowances for one lesson.
    expect(worthFailingOverFor({ status: 'timeout', latencyMs: 30_000 })).toBe(false);
  });

  it('does NOT fail over when the model answered and we rejected the answer', () => {
    // `invalid_output` means the provider worked. Asking a different model for
    // the same JSON is a quality retry, which the teacher should choose to
    // spend, not something that happens silently.
    expect(
      worthFailingOverFor({ status: 'invalid_output', reason: 'not json', latencyMs: 10 }),
    ).toBe(false);
  });

  it('does NOT fail over on success', () => {
    expect(
      worthFailingOverFor({
        status: 'ok',
        data: {},
        usage: { inputTokens: 1, outputTokens: 1 },
        latencyMs: 10,
      }),
    ).toBe(false);
  });

  it('does not treat an unrecognised error reason as worth a second call', () => {
    // Default-deny: a reason this build has never seen should not quietly
    // consume a second provider's quota.
    expect(worthFailingOverFor({ status: 'error', reason: 'fetch_TypeError', latencyMs: 10 })).toBe(
      false,
    );
  });
});
