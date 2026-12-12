import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { CHAT_AI_PROVIDERS, CHAT_AI_PROVIDER_LABELS, CHAT_AI_PROVIDER_MARKS } from '../../shared/constants.js';
import type { ChatAiProvider } from '../../shared/constants.js';
import { api } from '../lib/api.js';

type ProviderStatus = 'loading' | 'ready' | 'error';

export function useAiProvider(enabled: boolean) {
  const [providers, setProviders] = useState<ChatAiProvider[]>([]);
  const [selected, selectProvider] = useState<ChatAiProvider>('groq');
  const [status, setStatus] = useState<ProviderStatus>('loading');
  const [loadAttempt, setLoadAttempt] = useState(0);

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    void api.get<{ providers: unknown }>('/api/ai/chat/options', { signal: controller.signal })
      .then(({ providers }) => {
        if (controller.signal.aborted) return;
        if (!Array.isArray(providers)) throw new Error('Unexpected AI options response.');
        setProviders(CHAT_AI_PROVIDERS.filter((name) => providers.includes(name)));
        setStatus('ready');
      })
      .catch(() => {
        if (!controller.signal.aborted) setStatus('error');
      });
    return () => controller.abort();
  }, [enabled, loadAttempt]);

  const provider = status === 'ready' && enabled
    ? providers.includes(selected) ? selected : providers[0]
    : undefined;
  const retry = (): void => {
    setStatus('loading');
    setLoadAttempt((attempt) => attempt + 1);
  };
  return { providers, provider, selectProvider, status, retry };
}

/**
 * Both Groq and Gemini run on the school's own shared key -- a teacher just
 * switches between whichever are configured, same as any other toggle. Unlike
 * the NVIDIA option this replaced, neither one ever needs a personal key or a
 * "set up" link: a provider is either available or it is a disabled button.
 */
export function AiProviderPicker({
  providers,
  provider,
  onSelect,
  status,
  retry,
  disabled,
  label = 'AI model',
}: {
  providers: ChatAiProvider[];
  provider: ChatAiProvider | undefined;
  onSelect: (provider: ChatAiProvider) => void;
  status: ProviderStatus;
  retry: () => void;
  disabled?: boolean;
  label?: string;
}): ReactNode {
  return (
    <div className="chat-provider-options" role="group" aria-label={label}>
      {CHAT_AI_PROVIDERS.map((name) => {
        const available = status === 'ready' && providers.includes(name);
        const mark = (
          <span className={`chat-provider-mark chat-provider-mark--${name}`} aria-hidden="true">
            {CHAT_AI_PROVIDER_MARKS[name]}
          </span>
        );
        return (
          <button
            key={name}
            type="button"
            className="chat-mode"
            disabled={disabled || !available}
            aria-pressed={provider === name}
            onClick={() => onSelect(name)}
          >
            {mark}
            {CHAT_AI_PROVIDER_LABELS[name]}
          </button>
        );
      })}
      {status === 'loading' ? <p className="ai-provider-note" role="status">Checking AI models…</p> : null}
      {status === 'error' ? (
        <div className="ai-provider-note">
          <p role="status">Couldn’t load AI models.</p>
          <button type="button" className="btn btn-secondary" onClick={retry}>Retry loading AI models</button>
        </div>
      ) : null}
      {status === 'ready' && !providers.includes('gemini') ? (
        <p className="ai-provider-note" role="status">
          {providers.length ? 'Gemini isn’t available for this school.' : 'No AI models are available.'}{' '}
          Ask your school administrator to check the shared AI setup.
        </p>
      ) : null}
    </div>
  );
}
