import { afterEach, expect, it, vi } from 'vitest';
import { createNvidiaProvider } from '../../worker/ai/nvidia.js';
import type { AiRequest } from '../../worker/ai/provider.js';
import { nvidiaChatTrialKey, nvidiaPersonalConnection, nvidiaProductionConfig } from '../../worker/env.js';
import type { Env } from '../../worker/env.js';

const request: AiRequest = {
  system: 'Answer in JSON.',
  user: 'What is 7 plus 5?',
  responseSchema: { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] },
  maxOutputTokens: 2048,
  temperature: 1,
  timeoutMs: 5000,
};

afterEach(() => vi.unstubAllGlobals());

it('enables the NVIDIA trial only in development and respects the AI kill switch', () => {
  const env = { NVIDIA_API_KEY: 'trial-key' } as Env;
  expect(nvidiaChatTrialKey(env)).toBeUndefined();
  expect(nvidiaChatTrialKey({ ...env, ENVIRONMENT: 'production' })).toBeUndefined();
  expect(nvidiaChatTrialKey({ ...env, ENVIRONMENT: 'development', AI_ENABLED: 'false' })).toBeUndefined();
  expect(nvidiaChatTrialKey({ ...env, ENVIRONMENT: 'development' })).toBe('trial-key');
});

it('uses a dedicated HTTPS endpoint and model for production', async () => {
  const env = {
    ENVIRONMENT: 'production',
    NVIDIA_API_KEY: 'trial-key',
    NVIDIA_PRODUCTION_CHAT_URL: 'https://inference.example.test/v1/chat/completions',
    NVIDIA_PRODUCTION_MODEL: 'configured-model',
    NVIDIA_PRODUCTION_API_KEY: 'production-key',
  } as Env;
  const personalOnly = { ...env, NVIDIA_PRODUCTION_API_KEY: undefined };
  expect(nvidiaPersonalConnection(personalOnly)).toMatchObject({ trial: false, model: 'configured-model' });
  expect(nvidiaPersonalConnection({ ...env, NVIDIA_PRODUCTION_CHAT_URL: 'https://integrate.api.nvidia.com/v1/chat/completions' })).toBeUndefined();
  expect(nvidiaPersonalConnection({ ENVIRONMENT: 'production', NVIDIA_API_KEY: 'trial-key' } as Env)).toBeUndefined();
  expect(nvidiaProductionConfig({ ...env, NVIDIA_PRODUCTION_CHAT_URL: 'http://inference.example.test' })).toBeUndefined();
  expect(nvidiaProductionConfig({ ...env, AI_ENABLED: 'false' })).toBeUndefined();
  expect(nvidiaChatTrialKey(env)).toBeUndefined();
  const config = nvidiaProductionConfig(env);
  if (!config?.apiKey) throw new Error('Expected configured production credentials');
  const fetch = vi.fn((_url: string, _init: RequestInit) => Promise.resolve(Response.json({
    choices: [{ message: { content: '{"answer":"12"}' } }],
  })));
  vi.stubGlobal('fetch', fetch);
  await expect(createNvidiaProvider(config.apiKey, config.endpoint, config.model).generate(request))
    .resolves.toMatchObject({ status: 'ok' });
  const [url, init] = fetch.mock.calls[0]!;
  expect(url).toBe(env.NVIDIA_PRODUCTION_CHAT_URL);
  expect(new Headers(init.headers).get('authorization')).toBe('Bearer production-key');
  if (typeof init.body !== 'string') throw new Error('Expected a JSON request body');
  expect(JSON.parse(init.body)).toMatchObject({ model: 'configured-model' });
});

it('calls the pinned Inkling model and returns only the structured visible answer', async () => {
  const fetch = vi.fn((_url: string, _init: RequestInit) => Promise.resolve(Response.json({
    choices: [{ finish_reason: 'stop', message: { content: '{"answer":"12"}', reasoning_content: 'private reasoning' } }],
    usage: { prompt_tokens: 40, completion_tokens: 60 },
  })));
  vi.stubGlobal('fetch', fetch);
  const result = await createNvidiaProvider('trial-key').generate(request);
  expect(result).toMatchObject({ status: 'ok', data: { answer: '12' }, usage: { inputTokens: 40, outputTokens: 60 } });
  expect(JSON.stringify(result)).not.toContain('private reasoning');
  const [url, init] = fetch.mock.calls[0]!;
  expect(url).toBe('https://integrate.api.nvidia.com/v1/chat/completions');
  expect(new Headers(init.headers).get('authorization')).toBe('Bearer trial-key');
  if (typeof init.body !== 'string') throw new Error('Expected a JSON request body');
  const body: unknown = JSON.parse(init.body);
  expect(body).toMatchObject({ model: 'thinkingmachines/inkling-2-small', max_tokens: 2048, stream: false });
});

it.each([403, 429])('maps NVIDIA %s without exposing the upstream error body', async (status) => {
  vi.stubGlobal('fetch', () => Promise.resolve(new Response('sensitive upstream body', { status })));
  const result = await createNvidiaProvider('trial-key').generate(request);
  expect(result.status).toBe(status === 429 ? 'quota' : 'error');
  expect(JSON.stringify(result)).not.toContain('sensitive upstream body');
});
