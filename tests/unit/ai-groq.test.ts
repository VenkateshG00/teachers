/**
 * Groq (GroqCloud) adapter.
 *
 * Every response shape here was observed against the live API on 2026-11-30,
 * not inferred from the OpenAI spec. Two of these cases exist because the live
 * calls surprised me:
 *
 *   - gpt-oss-120b is a REASONING model. It spends completion tokens thinking
 *     before it writes, so a ceiling that is too low returns finish_reason
 *     "length" with content EMPTY. Reported as "cut short", never "empty".
 *   - the thinking comes back in a separate `reasoning` field. If it were ever
 *     concatenated into the content, JSON.parse would fail on perfectly good
 *     generations.
 *
 * The rest guard the boundary: the key and the prompt must not escape into any
 * returned field, and a bad key must not be reported as a spent quota.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { createGroqProvider } from '../../worker/ai/groq.js';
import type { AiRequest } from '../../worker/ai/provider.js';

const API_KEY = 'gsk-test-key-must-not-leak';
const MODEL = 'openai/gpt-oss-120b';

/** Appears only in the prompt. Seeing it in an outcome means prompt leakage. */
const PROMPT_CANARY = 'canary-topic-photosynthesis-4b19';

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

let captured: { url: string; init: RequestInit } | null = null;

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

/** The shape Groq's chat-completions endpoint actually returns. */
function groqBody(
  content: string | null,
  finishReason = 'stop',
  extra: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    id: 'chatcmpl-test',
    object: 'chat.completion',
    model: MODEL,
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: finishReason }],
    usage: { prompt_tokens: 873, completion_tokens: 2086, total_tokens: 2959 },
    ...extra,
  });
}

function jsonResponse(body: string, status = 200): Response {
  return new Response(body, { status, headers: { 'content-type': 'application/json' } });
}

function generate(request: AiRequest = aiRequest()) {
  return createGroqProvider(API_KEY, MODEL).generate(request);
}

function sentBody(): Record<string, unknown> {
  expect(captured).not.toBeNull();
  return JSON.parse(captured!.init.body as string) as Record<string, unknown>;
}

afterEach(() => {
  vi.unstubAllGlobals();
  captured = null;
});

describe('a well-formed response', () => {
  it('yields ok with the parsed JSON and chat-completions token field names', async () => {
    stubFetch(() => jsonResponse(groqBody('{"title":"Photosynthesis"}')));
    const outcome = await generate();

    expect(outcome.status).toBe('ok');
    if (outcome.status !== 'ok') return;
    expect(outcome.data).toEqual({ title: 'Photosynthesis' });
    // prompt_/completion_tokens. The Responses endpoint uses input_/output_,
    // and reading the wrong pair would silently record every call as 0 tokens,
    // so the quota ledger would never advance.
    expect(outcome.usage.inputTokens).toBe(873);
    expect(outcome.usage.outputTokens).toBe(2086);
  });

  it('ignores the separate reasoning field rather than parsing it as content', async () => {
    // Live shape: message = { role, content, reasoning }. Concatenating these
    // would make JSON.parse fail on a good generation.
    stubFetch(() =>
      jsonResponse(
        JSON.stringify({
          choices: [
            {
              message: {
                role: 'assistant',
                content: '{"title":"Correct"}',
                reasoning: 'The user wants a lesson, so I will...',
              },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }),
      ),
    );
    const outcome = await generate();
    if (outcome.status !== 'ok') throw new Error('expected ok');
    expect(outcome.data).toEqual({ title: 'Correct' });
  });

  it('preserves Telugu text through the adapter unchanged', async () => {
    // Verified live: the model does produce Telugu script. This guards against
    // any future encoding or escaping step mangling it on the way through.
    const telugu = 'విద్యార్థులు చేయగలరు';
    stubFetch(() => jsonResponse(groqBody(JSON.stringify({ title: telugu }))));
    const outcome = await generate();
    if (outcome.status !== 'ok') throw new Error('expected ok');
    expect((outcome.data as { title: string }).title).toBe(telugu);
  });
});

describe('the reasoning-budget trap', () => {
  it('reports an empty response at the token ceiling as CUT SHORT, not empty', async () => {
    /*
     * The live failure: at a low ceiling the model spends the whole budget
     * thinking and returns finish_reason "length" with content "". Both checks
     * would fire; order decides the message. "Cut short" lets the UI suggest a
     * shorter request. "Empty response" would send a teacher looking for a
     * fault that is not there.
     */
    stubFetch(() => jsonResponse(groqBody('', 'length')));
    const outcome = await generate();
    expect(outcome.status).toBe('invalid_output');
    if (outcome.status !== 'invalid_output') return;
    expect(outcome.reason).toBe('response was cut short');
  });

  it('reports truncated-but-non-empty output as cut short too', async () => {
    stubFetch(() => jsonResponse(groqBody('{"title":"half', 'length')));
    const outcome = await generate();
    if (outcome.status !== 'invalid_output') throw new Error('expected invalid_output');
    expect(outcome.reason).toBe('response was cut short');
  });

  it('reports a genuinely empty completion as empty', async () => {
    stubFetch(() => jsonResponse(groqBody('   ', 'stop')));
    const outcome = await generate();
    if (outcome.status !== 'invalid_output') throw new Error('expected invalid_output');
    expect(outcome.reason).toBe('empty response');
  });

  it('tolerates a null content without throwing', async () => {
    stubFetch(() => jsonResponse(groqBody(null, 'stop')));
    const outcome = await generate();
    expect(outcome.status).toBe('invalid_output');
  });
});

describe('the provider refusing the call', () => {
  it('maps 429 to quota, the one case worth retrying', async () => {
    // Covers both "too fast this minute" and "nothing left today"; Groq
    // documents no way to tell them apart, and both mean the same to a teacher.
    stubFetch(() => jsonResponse('{"error":{"message":"rate limit reached"}}', 429));
    const outcome = await generate();
    expect(outcome.status).toBe('quota');
  });

  it.each([
    ['401 — invalid key', 401],
    ['403 — forbidden', 403],
    ['400 — malformed request', 400],
    ['422 — semantic error or hallucination', 422],
    ['413 — request too large', 413],
    ['500 — provider fault', 500],
  ])('does NOT report %s as quota', async (_label, status) => {
    // `quota` tells a teacher to wait for a limit to reset. Waiting fixes
    // neither a revoked key nor a malformed request.
    stubFetch(() => jsonResponse('{"error":{"message":"nope"}}', status));
    const outcome = await generate();
    expect(outcome.status).toBe('error');
    if (outcome.status !== 'error') return;
    expect(outcome.reason).toBe(`http_${status}`);
  });

  it('never puts the provider error body into the reason', async () => {
    // A Groq error body echoes the offending request back. `reason` is logged.
    stubFetch(() =>
      jsonResponse(JSON.stringify({ error: { message: `bad: ${PROMPT_CANARY}` } }), 400),
    );
    const outcome = await generate();
    expect(JSON.stringify(outcome)).not.toContain(PROMPT_CANARY);
  });

  it('reports a timeout as timeout, not as an error', async () => {
    stubFetch(() => {
      const error = new Error('timed out');
      error.name = 'TimeoutError';
      throw error;
    });
    expect((await generate()).status).toBe('timeout');
  });

  it('reports a network failure naming only the failure kind', async () => {
    stubFetch(() => {
      const error = new Error(`connect failed for ${PROMPT_CANARY}`);
      error.name = 'TypeError';
      throw error;
    });
    const outcome = await generate();
    if (outcome.status !== 'error') throw new Error('expected error');
    expect(outcome.reason).toBe('fetch_TypeError');
    expect(outcome.reason).not.toContain(PROMPT_CANARY);
  });

  it('rejects a body that is not JSON', async () => {
    stubFetch(() => new Response('<html>gateway</html>', { status: 200 }));
    expect((await generate()).status).toBe('invalid_output');
  });

  it('rejects output that is prose rather than JSON', async () => {
    stubFetch(() => jsonResponse(groqBody('Here is your lesson!')));
    const outcome = await generate();
    if (outcome.status !== 'invalid_output') throw new Error('expected invalid_output');
    expect(outcome.reason).toBe('response was not valid json');
  });

  it('does not echo model text into the reason', async () => {
    stubFetch(() => jsonResponse(groqBody(`not json, about ${PROMPT_CANARY}`)));
    expect(JSON.stringify(await generate())).not.toContain(PROMPT_CANARY);
  });
});

describe('the outgoing request', () => {
  it('posts to the Groq chat-completions endpoint', async () => {
    stubFetch(() => jsonResponse(groqBody('{"title":"x"}')));
    await generate();
    // NOT api.x.ai: that is xAI's Grok, a different company with no free tier.
    expect(captured!.url).toBe('https://api.groq.com/openai/v1/chat/completions');
    expect(captured!.init.method).toBe('POST');
  });

  it('sends the key as a Bearer header and never in the URL or body', async () => {
    stubFetch(() => jsonResponse(groqBody('{"title":"x"}')));
    await generate();
    const headers = captured!.init.headers as Record<string, string>;
    expect(headers.authorization).toBe(`Bearer ${API_KEY}`);
    expect(captured!.url).not.toContain(API_KEY);
    expect(captured!.init.body as string).not.toContain(API_KEY);
  });

  it('asks for json_schema with strict false, so optional fields are allowed', async () => {
    /*
     * strict:true would be rejected: Groq documents "All fields must be
     * required and objects must set additionalProperties: false", and our
     * diagram schema is a flat object with every variant's fields optional
     * because the OpenAPI subset cannot express a discriminated union. Zod is
     * the real validation boundary either way.
     */
    stubFetch(() => jsonResponse(groqBody('{"title":"x"}')));
    const schema = { type: 'object', properties: { only: { type: 'string' } } };
    await generate(aiRequest({ responseSchema: schema }));

    const body = sentBody() as {
      response_format?: { type?: string; json_schema?: { strict?: boolean; schema?: unknown } };
    };
    expect(body.response_format?.type).toBe('json_schema');
    expect(body.response_format?.json_schema?.strict).toBe(false);
    expect(body.response_format?.json_schema?.schema).toEqual(schema);
  });

  it('sends system and user as separate messages', async () => {
    stubFetch(() => jsonResponse(groqBody('{"title":"x"}')));
    await generate();
    const messages = sentBody().messages as { role: string; content: string }[];
    expect(messages).toHaveLength(2);
    expect(messages[0]!.role).toBe('system');
    expect(messages[1]!.role).toBe('user');
    expect(messages[1]!.content).toContain(PROMPT_CANARY);
  });

  it('uses max_completion_tokens, not the deprecated max_tokens', async () => {
    // max_tokens is deprecated here. Sending it would not error -- it would
    // silently allow a far larger completion, and on an 8,000 tokens-per-minute
    // free tier one request would eat the whole minute.
    stubFetch(() => jsonResponse(groqBody('{"title":"x"}')));
    await generate(aiRequest({ maxOutputTokens: 1234 }));
    const body = sentBody();
    expect(body.max_completion_tokens).toBe(1234);
    expect(body.max_tokens).toBeUndefined();
  });

  it('requests a single choice, as the docs require', async () => {
    stubFetch(() => jsonResponse(groqBody('{"title":"x"}')));
    await generate();
    expect(sentBody().n).toBe(1);
  });

  it('omits reasoning_effort unless configured, so quality is not traded silently', async () => {
    stubFetch(() => jsonResponse(groqBody('{"title":"x"}')));
    await generate();
    expect(sentBody().reasoning_effort).toBeUndefined();
  });

  it('sends reasoning_effort when the operator sets it', async () => {
    stubFetch(() => jsonResponse(groqBody('{"title":"x"}')));
    await createGroqProvider(API_KEY, MODEL, 'low').generate(aiRequest());
    expect(sentBody().reasoning_effort).toBe('low');
  });

  it('names the model it was constructed with', async () => {
    stubFetch(() => jsonResponse(groqBody('{"title":"x"}')));
    await generate();
    expect(sentBody().model).toBe(MODEL);
  });
});
