import type { AiOutcome, AiProvider } from './provider.js';

export const NVIDIA_CHAT_URL = 'https://integrate.api.nvidia.com/v1/chat/completions';
export const NVIDIA_CHAT_MODEL = 'thinkingmachines/inkling-2-small';

interface Completion {
  choices?: { finish_reason?: string; message?: { content?: string | null } }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

export function createNvidiaProvider(
  apiKey: string,
  endpoint = NVIDIA_CHAT_URL,
  model = NVIDIA_CHAT_MODEL,
): AiProvider {
  return {
    name: 'nvidia',
    model,
    async generate(request): Promise<AiOutcome> {
      const start = Date.now();
      let response: Response;
      try {
        response = await fetch(endpoint, {
          method: 'POST',
          redirect: 'error',
          headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            model,
            messages: [
              { role: 'system', content: request.system },
              { role: 'user', content: request.user },
            ],
            max_tokens: request.maxOutputTokens,
            temperature: request.temperature,
            ...(model === NVIDIA_CHAT_MODEL ? { reasoning_effort: 'medium' } : {}),
            stream: false,
            response_format: {
              type: 'json_schema',
              json_schema: {
                name: 'lessonwell_response',
                strict: true,
                schema: { ...request.responseSchema, additionalProperties: false },
              },
            },
          }),
          signal: AbortSignal.timeout(request.timeoutMs),
        });
      } catch (error) {
        const latencyMs = Date.now() - start;
        const name = error instanceof Error ? error.name : 'UnknownError';
        return name === 'TimeoutError' || name === 'AbortError'
          ? { status: 'timeout', latencyMs }
          : { status: 'error', reason: `fetch_${name}`, latencyMs };
      }

      const latencyMs = Date.now() - start;
      if (response.status === 429) return { status: 'quota', latencyMs };
      // The upstream body may contain prompt text. Only its status leaves the adapter.
      if (!response.ok) return { status: 'error', reason: `http_${response.status}`, latencyMs };

      try {
        const completion = await response.json<Completion>();
        const choice = completion.choices?.[0];
        if (choice?.finish_reason === 'length') {
          return { status: 'invalid_output', reason: 'response was cut short', latencyMs };
        }
        const content = choice?.message?.content;
        if (typeof content !== 'string' || !content.trim()) {
          return { status: 'invalid_output', reason: 'empty response', latencyMs };
        }
        const data: unknown = JSON.parse(content);
        return {
          status: 'ok',
          data,
          usage: {
            inputTokens: completion.usage?.prompt_tokens ?? 0,
            outputTokens: completion.usage?.completion_tokens ?? 0,
          },
          latencyMs,
        };
      } catch {
        return { status: 'invalid_output', reason: 'response was not valid json', latencyMs };
      }
    },
  };
}
