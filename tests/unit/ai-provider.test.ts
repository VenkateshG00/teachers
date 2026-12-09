/**
 * The Gemini adapter and the idempotency hash.
 *
 * Two properties are under protection here.
 *
 * The first is that every way a provider call can end maps to a DISTINCT
 * outcome, because `worker/ai/service.ts` turns each one into a different
 * decision: a `quota` lets the UI say the free allowance is used up, a
 * `timeout` is retryable, an `invalid_output` is worth regenerating, and an
 * `error` is not the teacher's fault. Collapsing any of them into another
 * either hides a real failure or burns a slot of a very small free quota on a
 * retry that cannot succeed. The adapter must also keep the API key out of the
 * URL and keep the provider's error body — which can echo the prompt — out of
 * anything returned or logged.
 *
 * The second is that `hashRequest` canonicalises at EVERY depth. The hash is
 * what makes a repeated submission a replay rather than a second lesson, and a
 * hash that collides across genuinely different requests replays the wrong
 * answer back to the teacher.
 *
 * `fetch` is stubbed with a real `Response`, as `tests/unit/auth.test.ts` does,
 * so the adapter's own parsing runs rather than a mock of it.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { createGeminiProvider } from '../../worker/ai/gemini.js';
import { hashRequest } from '../../worker/ai/service.js';
import type { AiRequest } from '../../worker/ai/provider.js';

const API_KEY = 'AIza-test-key-must-not-leak';
const MODEL = 'gemini-3.5-flash-lite';

/**
 * A string that appears only in the prompt. Any outcome field containing it
 * would mean prompt text has escaped into something the Worker logs.
 */
const PROMPT_CANARY = 'canary-topic-long-division-7f3a';

function aiRequest(overrides: Partial<AiRequest> = {}): AiRequest {
  return {
    system: 'You are a lesson-planning assistant.',
    user: `The topic the teacher chose: ${PROMPT_CANARY}`,
    responseSchema: { type: 'object', properties: { title: { type: 'string' } } },
    maxOutputTokens: 2048,
    temperature: 0.4,
    timeoutMs: 5_000,
    ...overrides,
  };
}

interface Captured {
  readonly url: string;
  readonly init: RequestInit;
}

let captured: Captured | null = null;

/** Records the outgoing request, then returns whatever the test asks for. */
function stubFetch(respond: () => Response | Promise<Response>): void {
  captured = null;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown, init?: RequestInit) => {
      captured = { url: String(input), init: init ?? {} };
      return respond();
    }),
  );
}

/** A provider response body in the shape Gemini actually returns. */
function geminiBody(
  text: string,
  extra: Record<string, unknown> = {},
  finishReason = 'STOP',
): string {
  return JSON.stringify({
    candidates: [{ content: { parts: [{ text }] }, finishReason }],
    usageMetadata: { promptTokenCount: 731, candidatesTokenCount: 412 },
    ...extra,
  });
}

function jsonResponse(body: string, status = 200): Response {
  return new Response(body, { status, headers: { 'content-type': 'application/json' } });
}

function generate(request: AiRequest = aiRequest()) {
  return createGeminiProvider(API_KEY, MODEL).generate(request);
}

/** The raw JSON body the adapter actually sent. */
function sentBodyText(): string {
  expect(captured).not.toBeNull();
  const body = captured!.init.body;
  expect(typeof body).toBe('string');
  return body as string;
}

/** The body the adapter actually sent, parsed back. */
function sentBody(): Record<string, unknown> {
  return JSON.parse(sentBodyText()) as Record<string, unknown>;
}

afterEach(() => {
  vi.unstubAllGlobals();
  captured = null;
});

describe('a well-formed response', () => {
  it('yields ok with the parsed JSON and the token counts', async () => {
    stubFetch(() => jsonResponse(geminiBody('{"title":"Long division"}')));

    const outcome = await generate();

    expect(outcome.status).toBe('ok');
    if (outcome.status !== 'ok') return;
    expect(outcome.data).toEqual({ title: 'Long division' });
    // The counts are what app_ai_complete records, so they must come from the
    // provider rather than being estimated.
    expect(outcome.usage).toEqual({ inputTokens: 731, outputTokens: 412 });
    expect(outcome.latencyMs).toBeTypeOf('number');
  });

  it('joins a response split across several parts before parsing it', async () => {
    // Gemini may split one JSON document over several parts. Parsing only the
    // first would reject a perfectly good lesson as invalid output.
    stubFetch(() =>
      jsonResponse(
        JSON.stringify({
          candidates: [
            { content: { parts: [{ text: '{"title":"Frac' }, { text: 'tions"}' }] } },
          ],
          usageMetadata: {},
        }),
      ),
    );

    const outcome = await generate();
    expect(outcome.status).toBe('ok');
    if (outcome.status !== 'ok') return;
    expect(outcome.data).toEqual({ title: 'Fractions' });
    // Absent usage metadata must not read as NaN in the usage row.
    expect(outcome.usage).toEqual({ inputTokens: 0, outputTokens: 0 });
  });
});

describe('the provider refusing the call', () => {
  it('maps HTTP 429 to quota, not to error', async () => {
    // This is the distinction the UI depends on: "the free allowance is used
    // up" is a true statement a teacher can act on tomorrow, whereas an error
    // invites a retry that will fail the same way and looks like a bug.
    stubFetch(() => jsonResponse(JSON.stringify({ error: { code: 429 } }), 429));

    const outcome = await generate();
    expect(outcome.status).toBe('quota');
  });

  it('maps a timed-out fetch to timeout', async () => {
    // AbortSignal.timeout rejects with a TimeoutError. Treating it as a plain
    // error would lose the retryable-after-a-moment meaning.
    stubFetch(() => {
      const error = new Error('The operation was aborted due to timeout');
      error.name = 'TimeoutError';
      throw error;
    });

    expect((await generate()).status).toBe('timeout');
  });

  it('maps an aborted fetch to timeout as well', async () => {
    stubFetch(() => {
      const error = new Error('aborted');
      error.name = 'AbortError';
      throw error;
    });

    expect((await generate()).status).toBe('timeout');
  });

  it('maps a transport failure to error with the failure name only', async () => {
    stubFetch(() => {
      const error = new Error(`could not reach host while sending ${PROMPT_CANARY}`);
      error.name = 'TypeError';
      throw error;
    });

    const outcome = await generate();
    expect(outcome.status).toBe('error');
    if (outcome.status !== 'error') return;
    expect(outcome.reason).toBe('fetch_TypeError');
    // A network error message can quote the request. It must not travel on.
    expect(JSON.stringify(outcome)).not.toContain(PROMPT_CANARY);
  });

  it('maps a non-ok status to error whose reason carries only the status code', async () => {
    // Gemini's 400 body quotes the offending request back. That body must not
    // reach `reason`, which worker/ai/service.ts puts into an ApiError detail
    // and the log line.
    stubFetch(() =>
      jsonResponse(
        JSON.stringify({ error: { message: `Invalid value at contents: ${PROMPT_CANARY}` } }),
        400,
      ),
    );

    const outcome = await generate();
    expect(outcome.status).toBe('error');
    if (outcome.status !== 'error') return;
    expect(outcome.reason).toBe('http_400');
    expect(JSON.stringify(outcome)).not.toContain(PROMPT_CANARY);
  });

  it('reports a 500 the same way, with its own status code', async () => {
    stubFetch(() => jsonResponse('{"error":"upstream"}', 503));

    const outcome = await generate();
    expect(outcome.status).toBe('error');
    if (outcome.status !== 'error') return;
    expect(outcome.reason).toBe('http_503');
  });
});

describe('a response that cannot be used', () => {
  /** Every one of these is invalid_output, each with its own reason. */
  const cases: { name: string; response: () => Response; reason: string }[] = [
    {
      name: 'a body that is not JSON at all',
      response: () => jsonResponse('<html>gateway</html>'),
      reason: 'response was not json',
    },
    {
      name: 'promptFeedback.blockReason',
      response: () =>
        jsonResponse(
          JSON.stringify({ promptFeedback: { blockReason: 'SAFETY' }, candidates: [] }),
        ),
      reason: 'blocked: SAFETY',
    },
    {
      name: 'finishReason MAX_TOKENS',
      response: () => jsonResponse(geminiBody('{"title":"Long div', {}, 'MAX_TOKENS')),
      reason: 'response was cut short',
    },
    {
      name: 'finishReason SAFETY',
      response: () => jsonResponse(geminiBody('', {}, 'SAFETY')),
      reason: 'blocked by safety filter',
    },
    {
      name: 'an empty response',
      response: () => jsonResponse(geminiBody('   \n  ')),
      reason: 'empty response',
    },
    {
      name: 'text that is not valid JSON',
      response: () => jsonResponse(geminiBody('Here is your lesson plan!')),
      reason: 'response was not valid json',
    },
    {
      name: 'no candidates at all',
      response: () => jsonResponse(JSON.stringify({ usageMetadata: {} })),
      reason: 'empty response',
    },
  ];

  for (const { name, response, reason } of cases) {
    it(`treats ${name} as invalid_output with a distinguishable reason`, async () => {
      stubFetch(response);

      const outcome = await generate();
      expect(outcome.status).toBe('invalid_output');
      if (outcome.status !== 'invalid_output') return;
      expect(outcome.reason).toBe(reason);
    });
  }

  it('distinguishes a truncated response from one blocked by the safety filter', async () => {
    // "Cut short" means ask for less; "blocked by safety filter" means rewrite
    // the topic. One shared reason would make both unactionable.
    stubFetch(() => jsonResponse(geminiBody('{"a":1', {}, 'MAX_TOKENS')));
    const cut = await generate();
    stubFetch(() => jsonResponse(geminiBody('{"a":1', {}, 'SAFETY')));
    const blocked = await generate();

    expect(cut.status).toBe('invalid_output');
    expect(blocked.status).toBe('invalid_output');
    if (cut.status !== 'invalid_output' || blocked.status !== 'invalid_output') return;
    expect(cut.reason).not.toBe(blocked.reason);
  });

  it('prefers a prompt-level block over anything in the candidate', async () => {
    // A blocked prompt is a different conversation with the teacher from a
    // malformed answer, and it is the more accurate one.
    stubFetch(() =>
      jsonResponse(
        JSON.stringify({
          promptFeedback: { blockReason: 'OTHER' },
          candidates: [{ content: { parts: [{ text: '{"title":"ok"}' }] } }],
        }),
      ),
    );

    const outcome = await generate();
    expect(outcome.status).toBe('invalid_output');
    if (outcome.status !== 'invalid_output') return;
    expect(outcome.reason).toBe('blocked: OTHER');
  });
});

describe('the outgoing request', () => {
  it('sends the API key in the x-goog-api-key header and never in the URL', async () => {
    // A key in a URL or query string is recorded by every proxy, CDN and
    // access log between here and Google, and cannot be unrecorded.
    stubFetch(() => jsonResponse(geminiBody('{}')));
    await generate();

    expect(captured).not.toBeNull();
    const headers = new Headers(captured!.init.headers);
    expect(headers.get('x-goog-api-key')).toBe(API_KEY);

    expect(captured!.url).not.toContain(API_KEY);
    expect(captured!.url).not.toContain('key=');
    expect(new URL(captured!.url).search).toBe('');
    expect(captured!.url).toBe(
      `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`,
    );
  });

  it('does not put the key in the body either', async () => {
    stubFetch(() => jsonResponse(geminiBody('{}')));
    await generate();
    expect(sentBodyText()).not.toContain(API_KEY);
  });

  it('carries safety settings for all four harm categories, none of them loosened', async () => {
    // This is classroom material for children. A later edit that drops a
    // category or sets BLOCK_NONE would not fail any other test.
    stubFetch(() => jsonResponse(geminiBody('{}')));
    await generate();

    const settings = sentBody().safetySettings as { category: string; threshold: string }[];
    expect(settings).toBeInstanceOf(Array);
    expect(settings.map((s) => s.category).sort()).toEqual([
      'HARM_CATEGORY_DANGEROUS_CONTENT',
      'HARM_CATEGORY_HARASSMENT',
      'HARM_CATEGORY_HATE_SPEECH',
      'HARM_CATEGORY_SEXUALLY_EXPLICIT',
    ]);
    for (const setting of settings) {
      expect(['BLOCK_LOW_AND_ABOVE', 'BLOCK_MEDIUM_AND_ABOVE']).toContain(setting.threshold);
    }
  });

  it('asks for JSON constrained to the caller’s schema, and bounds the generation', async () => {
    stubFetch(() => jsonResponse(geminiBody('{}')));
    const request = aiRequest();
    await generate(request);

    const config = sentBody().generationConfig as Record<string, unknown>;
    expect(config.responseMimeType).toBe('application/json');
    expect(config.responseSchema).toEqual(request.responseSchema);
    // An unbounded maxOutputTokens on a free tier is a bill or a cut-off.
    expect(config.maxOutputTokens).toBe(request.maxOutputTokens);
    expect(config.temperature).toBe(request.temperature);
  });

  it('keeps the developer instructions out of the user turn', async () => {
    // The separation is the whole prompt-injection mitigation: if the system
    // text were concatenated into `contents`, untrusted material would sit
    // beside instructions as a peer.
    stubFetch(() => jsonResponse(geminiBody('{}')));
    const request = aiRequest();
    await generate(request);

    const body = sentBody();
    const system = body.systemInstruction as { parts: { text: string }[] };
    const contents = body.contents as { role: string; parts: { text: string }[] }[];

    expect(system.parts[0]!.text).toBe(request.system);
    expect(contents).toHaveLength(1);
    expect(contents[0]!.role).toBe('user');
    expect(contents[0]!.parts[0]!.text).toBe(request.user);
    expect(system.parts[0]!.text).not.toContain(PROMPT_CANARY);
  });

  it('attaches an abort signal, so a hung provider cannot hold a Worker open', async () => {
    stubFetch(() => jsonResponse(geminiBody('{}')));
    await generate(aiRequest({ timeoutMs: 1_234 }));
    expect(captured!.init.signal).toBeDefined();
    expect(captured!.init.method).toBe('POST');
  });
});

describe('hashRequest', () => {
  it('is stable across key order, which is what makes a retry a replay', async () => {
    // The browser may serialise the fingerprint in a different order after a
    // refresh. If that changed the hash, app_ai_reserve would call it a reused
    // key and refuse the resubmission instead of replaying the draft.
    const a = await hashRequest({ mode: 'explain', grade: '5', topic: 'Fractions' });
    const b = await hashRequest({ topic: 'Fractions', mode: 'explain', grade: '5' });
    expect(a).toBe(b);
  });

  it('returns a 64-character hex SHA-256 digest', async () => {
    expect(await hashRequest({ mode: 'ask' })).toMatch(/^[0-9a-f]{64}$/);
  });

  it('changes when the content changes', async () => {
    const a = await hashRequest({ mode: 'explain', topic: 'Fractions' });
    const b = await hashRequest({ mode: 'explain', topic: 'Photosynthesis' });
    expect(a).not.toBe(b);
  });

  it('distinguishes a missing field from an empty one', async () => {
    const a = await hashRequest({ mode: 'explain', context: '' });
    const b = await hashRequest({ mode: 'explain' });
    expect(a).not.toBe(b);
  });

  it('canonicalises NESTED keys by order, at every depth', async () => {
    // Regression test. A previous version passed a key array as
    // JSON.stringify's second argument; that argument is a replacer, which
    // FILTERS properties at every level rather than ordering them.
    const a = await hashRequest({
      mode: 'explain',
      ctx: { grade: '5', topic: 'Fractions', nested: { language: 'both', duration: 40 } },
    });
    const b = await hashRequest({
      ctx: { nested: { duration: 40, language: 'both' }, topic: 'Fractions', grade: '5' },
      mode: 'explain',
    });
    expect(a).toBe(b);
  });

  it('does not collide when only a nested VALUE differs', async () => {
    // The sharp edge of the replacer bug: `topic` is not a top-level key, so a
    // key-array replacer dropped it entirely and these two hashed the same.
    // app_ai_reserve would then treat the second request as a replay and hand
    // the teacher a lesson about the wrong subject.
    const a = await hashRequest({ mode: 'explain', ctx: { topic: 'Fractions' } });
    const b = await hashRequest({ mode: 'explain', ctx: { topic: 'Photosynthesis' } });
    expect(a).not.toBe(b);
  });

  it('does not collide when a nested value differs several levels down', async () => {
    const a = await hashRequest({ a: { b: { c: { d: 'one' } } } });
    const b = await hashRequest({ a: { b: { c: { d: 'two' } } } });
    expect(a).not.toBe(b);
  });

  it('keeps array order significant', async () => {
    // Objectives are ordered; the lesson is built around them in sequence, so
    // a reordering is a different request, not the same one.
    const a = await hashRequest({ objectives: ['add', 'subtract'] });
    const b = await hashRequest({ objectives: ['subtract', 'add'] });
    expect(a).not.toBe(b);
  });

  it('canonicalises objects inside arrays too', async () => {
    const a = await hashRequest({ items: [{ x: 1, y: 2 }] });
    const b = await hashRequest({ items: [{ y: 2, x: 1 }] });
    expect(a).toBe(b);
  });

  it('ignores an explicitly undefined field, as JSON would', async () => {
    const a = await hashRequest({ mode: 'explain', extra: undefined });
    const b = await hashRequest({ mode: 'explain' });
    expect(a).toBe(b);
  });

  it('does not confuse a number with its string form', async () => {
    const a = await hashRequest({ durationMinutes: 40 });
    const b = await hashRequest({ durationMinutes: '40' });
    expect(a).not.toBe(b);
  });
});
