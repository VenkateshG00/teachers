import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { CHAT_AI_PROVIDERS, CHAT_AI_PROVIDER_LABELS, CHAT_AI_PROVIDER_MARKS } from '../../shared/constants.js';
import type { ChatAiProvider } from '../../shared/constants.js';
import { api } from '../lib/api.js';

export function useAiProvider(enabled: boolean) {
  const [providers, setProviders] = useState<ChatAiProvider[]>([]);
  const [selected, selectProvider] = useState<ChatAiProvider>('groq');

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    void api.get<{ providers: ChatAiProvider[] }>('/api/ai/chat/options', { signal: controller.signal })
      .then(({ providers }) => {
        if (controller.signal.aborted) return;
        setProviders(providers);
      })
      .catch(() => {
        if (!controller.signal.aborted) setProviders([]);
      });
    return () => controller.abort();
  }, [enabled]);

  const provider = providers.includes(selected) ? selected : providers[0];
  return { providers, provider, selectProvider };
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
  disabled,
  label = 'AI model',
}: {
  providers: ChatAiProvider[];
  provider: ChatAiProvider | undefined;
  onSelect: (provider: ChatAiProvider) => void;
  disabled?: boolean;
  label?: string;
}): ReactNode {
  return (
    <div className="chat-provider-options" role="group" aria-label={label}>
      {CHAT_AI_PROVIDERS.map((name) => {
        const available = providers.includes(name);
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
    </div>
  );
}
