/**
 * Groq (GroqCloud) adapter.
 *
 * NOT xAI's Grok. Different company, different API, different billing: Grok is
 * api.x.ai and has no free tier, Groq is api.groq.com and has one. The names
 * differ by a letter and the distinction decides whether this project still
 * costs nothing to run, so it is written out here rather than left to the
 * reader.
 *
 * Talks REST directly, for the same reasons as the Gemini adapter: request and
 * timeout behaviour stays ours, one less supply-chain dependency (security
 * checks 37, 38), and a small Worker bundle.
 *
 * WHY `strict: false`. Groq's structured output has two modes. Strict mode
 * constrains decoding, but its documented rule is "All fields must be required
 * and objects must set additionalProperties: false" — optional fields are not
 * supported. Our diagram schema is deliberately a flat object with `kind` as an
 * enum and every variant's fields optional, because the OpenAPI subset cannot
 * express a discriminated union (see schemas.ts). Strict mode would reject it
 * outright, and rewriting every schema to all-required-with-nulls would move a
 * real constraint out of Zod and into a provider-specific dialect.
 *
 * Best-effort mode accepts the schemas we already have, and it costs us nothing
 * in safety: the schema sent to a provider has never been the validation
 * boundary here. `shared/lesson.ts`, `shared/quiz.ts` and `shared/diagram.ts`
 * are, every response is re-parsed through them, and `checkDiagramConsistency`
 * re-derives the arithmetic. The schema's job is to reduce how often a response
 * has to be rejected, not to decide whether it is safe.
 *
 * FREE-TIER REALITY, verified against console.groq.com/docs 2026-11-30. On the
 * free plan `openai/gpt-oss-120b` is listed at 30 requests/minute, 1,000
 * requests/day, 8,000 tokens/minute and 200,000 tokens/day. The tokens-per-
 * MINUTE figure is the binding one: a lesson request plus its response can run
 * to a few thousand tokens, so two or three generations in a minute can exhaust
 * it even though the daily request count is nowhere near spent. Groq's own
 * pages disagree about which figures belong to which plan, and limits apply to
 * the ORGANISATION rather than the key, so this adapter hardcodes no number.
 * The operator sets the workspace quota from the real figure on
 * console.groq.com/settings/limits, exactly as with Gemini.
 */

import type { AiProvider, AiRequest, AiOutcome } from './provider.js';

const API_URL = 'https://api.groq.com/openai/v1/chat/completions';

interface GroqResponse {
  choices?: {
    message?: { content?: string | null };
    finish_reason?: string;
  }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
  error?: { message?: string; type?: string };
}

/**
 * Groq's reasoning models spend part of the completion budget thinking before
 * they emit anything visible, and the thinking is billed against the same
 * tokens-per-minute allowance as the answer. Measured on gpt-oss-120b for one
 * short bilingual request, 2026-11-30:
 *
 *   effort    reasoning   visible   total
 *   low              18       237     380
 *   medium          600       201     926
 *   high           1288       177    1590
 *
 * So effort is the main lever on free-tier throughput: `low` roughly doubles how
 * many requests fit in a minute, for the same amount of visible output. It is
 * NOT set by default, because that would quietly trade lesson quality for
 * throughput on the operator's behalf. `AI_REASONING_EFFORT=low` is the
 * documented switch for a school that would rather have more generations than
 * better ones.
 */
export type ReasoningEffort = 'low' | 'medium' | 'high';

export function createGroqProvider(
  /**
   * The key for THIS adapter. The caller picks it -- a teacher's own key, the
   * platform's primary, or the platform's fallback (see `groqKeyChain` in
   * service.ts) -- and the adapter neither knows nor records which it got. It is
   * sent as an Authorization header below and goes nowhere else: it is never
   * logged, never put in an outcome, and never echoed in an error reason.
   */
  apiKey: string,
  model: string,
  reasoningEffort?: ReasoningEffort,
): AiProvider {
  return {
    name: 'groq',
    model,

    async generate(request: AiRequest): Promise<AiOutcome> {
      const started = Date.now();

      const body = {
        model,
        messages: [
          { role: 'system', content: request.system },
          { role: 'user', content: request.user },
        ],
        temperature: request.temperature,
        // `max_tokens` is deprecated on this endpoint. Sending the wrong name
        // would not error; it would silently allow a far larger completion,
        // which on an 8,000 tokens-per-minute budget spends the whole minute on
        // one request.
        max_completion_tokens: request.maxOutputTokens,
        // The docs require n to be 1.
        n: 1,
        ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
        response_format: {
          type: 'json_schema',
          json_schema: {
            name: 'lessonwell_response',
            // See the note above: best-effort, because our schemas have
            // optional fields by design and Zod is the real boundary.
            strict: false,
            schema: request.responseSchema,
          },
        },
      };

      let response: Response;
      try {
        response = await fetch(API_URL, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            // A header, not a query parameter, so the key cannot reach a proxy
            // access log (security checks 03, 35).
            authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(request.timeoutMs),
        });
      } catch (error) {
        const latencyMs = Date.now() - started;
        const name = (error as Error).name;
        if (name === 'TimeoutError' || name === 'AbortError') return { status: 'timeout', latencyMs };
        return { status: 'error', reason: `fetch_${name}`, latencyMs };
      }

      const latencyMs = Date.now() - started;

      // 429 covers both "too fast this minute" and "nothing left today"; Groq
      // documents no way to tell them apart beyond the remaining-requests
      // header. Both mean the same thing to a teacher -- the assistant is
      // unavailable, try later -- and both are the one case worth retrying.
      if (response.status === 429) return { status: 'quota', latencyMs };

      // Documented as not charged, and worth retrying later rather than
      // presenting as a failed request.
      if (response.status === 503 || response.status === 502) {
        return { status: 'error', reason: `http_${response.status}`, latencyMs };
      }

      if (!response.ok) {
        /*
         * Deliberately NOT collapsed into `quota`. 401 is an invalid key and
         * 400 is a malformed request; telling a teacher to wait for a limit to
         * reset would be wrong, because waiting fixes neither. The reason
         * carries the status so the operator can see which.
         *
         * The provider's error body can echo the prompt, so it is never read
         * into a field that is logged or returned.
         */
        return { status: 'error', reason: `http_${response.status}`, latencyMs };
      }

      let parsed: GroqResponse;
      try {
        parsed = await response.json<GroqResponse>();
      } catch {
        return { status: 'invalid_output', reason: 'response was not json', latencyMs };
      }

      const choice = parsed.choices?.[0];

      /*
       * `length` means the completion hit the ceiling. On a reasoning model this
       * has a failure mode worth naming: the thinking is charged to the same
       * budget, so a ceiling that is too low returns finish_reason "length" with
       * message.content EMPTY -- the model spent everything before writing a
       * word. Observed directly against gpt-oss-120b at 20 max tokens. Checking
       * finish_reason BEFORE the empty-text check is what makes that report
       * "cut short" rather than the misleading "empty response".
       */
      if (choice?.finish_reason === 'length') {
        return { status: 'invalid_output', reason: 'response was cut short', latencyMs };
      }

      const text = choice?.message?.content ?? '';
      if (!text.trim()) return { status: 'invalid_output', reason: 'empty response', latencyMs };

      let data: unknown;
      try {
        data = JSON.parse(text);
      } catch {
        return { status: 'invalid_output', reason: 'response was not valid json', latencyMs };
      }

      return {
        status: 'ok',
        data,
        usage: {
          // Chat Completions names these prompt_/completion_tokens. The
          // Responses endpoint uses input_/output_tokens; this is not that
          // endpoint.
          inputTokens: parsed.usage?.prompt_tokens ?? 0,
          outputTokens: parsed.usage?.completion_tokens ?? 0,
        },
        latencyMs,
      };
    },
  };
}
