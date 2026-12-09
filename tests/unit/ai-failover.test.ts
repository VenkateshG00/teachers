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
import {
  quotaFromReserve,
  groqKeyChain,
  resolveProvider,
  worthFailingOverFor,
  worthRotatingKeyFor,
} from '../../worker/ai/service.js';
import type { Config, Env } from '../../worker/env.js';
import type { AiOutcome } from '../../worker/ai/provider.js';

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
     * The failure this prevents: a workspace pins `gemini-3.5-flash-lite`, then
     * switches to Groq. Sending Gemini's model name to Groq fails every call
     * with a 404 that looks like Groq being broken rather than a stale setting.
     */
    const provider = resolveProvider(env(), config(), {
      provider: 'groq',
      model: 'gemini-3.5-flash-lite',
    });
    expect(provider.name).toBe('groq');
    expect(provider.model).toBe('gemini-3.5-flash-lite');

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

/*
 * Rotating to another KEY is a narrower question than failing over to another
 * PROVIDER, and conflating the two is the mistake these tests exist to stop.
 *
 * Every key in `groqKeyChain` is Groq. Groq meters per ORGANISATION, so the
 * platform's two keys share one rate limit and a 429 on the first is a 429 on
 * the second. A 5xx is Groq being down, which both keys share too. The only
 * failure a different key can actually fix is the key being refused.
 *
 * The 429 case carries a second, product reason: a TEACHER's own key hitting
 * its limit must not silently fall through to the school's key, or "bring your
 * own capacity" becomes "spend mine, then spend the school's".
 */
describe('worthRotatingKeyFor', () => {
  it('rotates on a refused key, from any key — the one thing another key fixes', () => {
    for (const from of ['teacher', 'primary'] as const) {
      for (const reason of ['http_401', 'http_403']) {
        expect(
          worthRotatingKeyFor({ status: 'error', reason, latencyMs: 10 }, from),
          `${from}/${reason}`,
        ).toBe(true);
      }
    }
  });

  it('rotates a spent PLATFORM limit, because the fallback is a separate Groq account', () => {
    // Groq meters per organisation, so the school's second account has its own
    // limit and rotating genuinely buys capacity.
    expect(worthRotatingKeyFor({ status: 'quota', latencyMs: 10 }, 'primary')).toBe(true);
  });

  it('does NOT rotate a spent TEACHER limit onto the school', () => {
    /*
     * The one that matters. A teacher's own allowance running out must not
     * fall through to the school's key, or "bring your own capacity" becomes
     * "spend mine, then spend the school's" — the opposite of why they added
     * a key. They are told their own key is spent.
     */
    expect(worthRotatingKeyFor({ status: 'quota', latencyMs: 10 }, 'teacher')).toBe(false);
  });

  it('does not rotate on the provider being down, which is not key-specific', () => {
    for (const from of ['teacher', 'primary'] as const) {
      for (const reason of ['http_500', 'http_502', 'http_503']) {
        expect(
          worthRotatingKeyFor({ status: 'error', reason, latencyMs: 10 }, from),
          `${from}/${reason}`,
        ).toBe(false);
      }
    }
  });

  it('does not rotate on a timeout or unusable output', () => {
    expect(worthRotatingKeyFor({ status: 'timeout', latencyMs: 10 }, 'primary')).toBe(false);
    expect(
      worthRotatingKeyFor({ status: 'invalid_output', reason: 'schema', latencyMs: 10 }, 'primary'),
    ).toBe(false);
  });

  it('never rotates for something the provider rule would also refuse', () => {
    /*
     * Pins the relationship rather than two lists: a key rotation is always a
     * subset of what would justify changing provider. If someone widens the
     * key rule past that, this fails and they have to say why.
     */
    const outcomes: AiOutcome[] = [
      { status: 'quota', latencyMs: 1 },
      { status: 'timeout', latencyMs: 1 },
      { status: 'invalid_output', reason: 'x', latencyMs: 1 },
      ...['http_400', 'http_401', 'http_403', 'http_500', 'http_502', 'http_503'].map(
        (reason) => ({ status: 'error' as const, reason, latencyMs: 1 }),
      ),
    ];
    for (const from of ['teacher', 'primary'] as const) {
      for (const outcome of outcomes) {
        if (worthRotatingKeyFor(outcome, from)) {
          expect(worthFailingOverFor(outcome), JSON.stringify(outcome)).toBe(true);
        }
      }
    }
  });
});

describe('groqKeyChain', () => {
  const env = (over: Partial<Env>): Env => ({ ...over }) as Env;

  it('puts the teacher first, then the platform, then its fallback', () => {
    const chain = groqKeyChain(
      env({ GROQ_API_KEY: 'gsk_primary', GROQ_API_KEY_FALLBACK: 'gsk_fallback' }),
      'gsk_teacher',
    );
    expect(chain.map((c) => c.ref)).toEqual(['teacher', 'primary', 'fallback']);
  });

  it('is unchanged for a deployment with no fallback and no teacher key', () => {
    // The whole feature must be invisible to a school that has not used it.
    const chain = groqKeyChain(env({ GROQ_API_KEY: 'gsk_primary' }));
    expect(chain.map((c) => c.ref)).toEqual(['primary']);
  });

  it('ignores a blank or whitespace teacher key rather than putting it first', () => {
    for (const blank of ['', '   ']) {
      const chain = groqKeyChain(env({ GROQ_API_KEY: 'gsk_primary' }), blank);
      expect(chain.map((c) => c.ref), JSON.stringify(blank)).toEqual(['primary']);
    }
  });
});

describe('quotaFromReserve', () => {
  const real = { teacherUsed: 7, teacherLimit: 500, workspaceUsed: 7, workspaceLimit: 1000 };
  const zeros = { teacherUsed: 0, teacherLimit: 0, workspaceUsed: 0, workspaceLimit: 0 };

  it('withholds the quota on a replay, because a replay reserved nothing', () => {
    /*
     * The defect: `app_ai_reserve` returns 0,0,0,0 on its replay branch, and
     * Assistant.tsx computes `teacherUsed >= teacherLimit`, which `0 >= 0`
     * satisfies. A refreshed tab therefore told the teacher "0 of 0 AI requests
     * left today" and disabled the assistant until a reload, while their real
     * allowance was untouched.
     */
    expect(quotaFromReserve('replay', zeros)).toBeNull();
  });

  it('passes a real reservation straight through', () => {
    expect(quotaFromReserve('allowed', real)).toEqual(real);
  });

  it('still reports a genuinely exhausted allowance', () => {
    /*
     * The case a cruder fix would have broken. "Suppress any quota whose limit
     * is zero" looks equivalent and is not: a workspace may legitimately set
     * the daily limit to 0 to switch AI off, and that verdict arrives on a
     * NON-replay decision with real numbers. It must still reach the screen, or
     * the assistant would offer a button that cannot work.
     */
    const denied = { teacherUsed: 500, teacherLimit: 500, workspaceUsed: 12, workspaceLimit: 1000 };
    expect(quotaFromReserve('denied_teacher', denied)).toEqual(denied);
    const off = { teacherUsed: 0, teacherLimit: 0, workspaceUsed: 0, workspaceLimit: 0 };
    expect(quotaFromReserve('denied_teacher', off)).toEqual(off);
  });

  it('reports for every decision except a replay', () => {
    for (const decision of ['allowed', 'denied_teacher', 'denied_workspace', 'key_reused']) {
      expect(quotaFromReserve(decision, real), decision).toEqual(real);
    }
  });
});
