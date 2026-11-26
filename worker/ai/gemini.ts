/**
 * Gemini adapter.
 *
 * Talks to the REST endpoint directly rather than through the SDK. Three reasons,
 * in order of weight: the request and timeout behaviour stays fully under our
 * control, there is one less dependency in the supply chain (security checks 37,
 * 38), and the Worker bundle stays small.
 *
 * Free-tier reality, verified 2026-11-26: Google's published free-tier limits for
 * Flash models have been reduced substantially and are reported around 20 requests
 * per project per day, with per-minute limits as well. Secondary sources disagree
 * and Google does not guarantee free limits, so the app does NOT hardcode a number:
 * the operator sets the workspace quota (docs/AI_PROVIDER.md explains how to read
 * the real figure from AI Studio) and a provider 429 is surfaced as a clean
 * "quota exhausted" state rather than an error.
 */

import type { AiProvider, AiRequest, AiOutcome } from './provider.js';

const API_BASE = 'https://generativelanguage.googleapis.com/v1beta';

interface GeminiCandidate {
  content?: { parts?: { text?: string }[] };
  finishReason?: string;
}

interface GeminiResponse {
  candidates?: GeminiCandidate[];
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
  promptFeedback?: { blockReason?: string };
}

export function createGeminiProvider(apiKey: string, model: string): AiProvider {
  return {
    name: 'gemini',
    model,

    async generate(request: AiRequest): Promise<AiOutcome> {
      const started = Date.now();
      const url = `${API_BASE}/models/${encodeURIComponent(model)}:generateContent`;

      const body = {
        systemInstruction: { parts: [{ text: request.system }] },
        contents: [{ role: 'user', parts: [{ text: request.user }] }],
        generationConfig: {
          temperature: request.temperature,
          maxOutputTokens: request.maxOutputTokens,
          // Structured output: the model is constrained to our schema rather than
          // asked politely for JSON. We still re-validate on return.
          responseMimeType: 'application/json',
          responseSchema: request.responseSchema,
        },
        // Classroom material for children. The defaults are loosened nowhere.
        safetySettings: [
          { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_MEDIUM_AND_ABOVE' },
          { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_MEDIUM_AND_ABOVE' },
          { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_LOW_AND_ABOVE' },
          { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_MEDIUM_AND_ABOVE' },
        ],
      };

      let response: Response;
      try {
        response = await fetch(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            // Header rather than a query parameter, so the key cannot end up in a
            // proxy access log (security checks 03, 35).
            'x-goog-api-key': apiKey,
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

      if (response.status === 429) return { status: 'quota', latencyMs };
      if (!response.ok) {
        // The provider's error body can echo the prompt, so it is not read into
        // any field that is logged or returned.
        return { status: 'error', reason: `http_${response.status}`, latencyMs };
      }

      let parsed: GeminiResponse;
      try {
        parsed = await response.json<GeminiResponse>();
      } catch {
        return { status: 'invalid_output', reason: 'response was not json', latencyMs };
      }

      if (parsed.promptFeedback?.blockReason) {
        return {
          status: 'invalid_output',
          reason: `blocked: ${parsed.promptFeedback.blockReason}`,
          latencyMs,
        };
      }

      const candidate = parsed.candidates?.[0];
      if (candidate?.finishReason === 'MAX_TOKENS') {
        // A truncated JSON document would fail to parse below anyway, but saying so
        // precisely lets the UI suggest a shorter request.
        return { status: 'invalid_output', reason: 'response was cut short', latencyMs };
      }
      if (candidate?.finishReason === 'SAFETY') {
        return { status: 'invalid_output', reason: 'blocked by safety filter', latencyMs };
      }

      const text = candidate?.content?.parts?.map((p) => p.text ?? '').join('') ?? '';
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
          inputTokens: parsed.usageMetadata?.promptTokenCount ?? 0,
          outputTokens: parsed.usageMetadata?.candidatesTokenCount ?? 0,
        },
        latencyMs,
      };
    },
  };
}
