import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { CHAT_AI_PROVIDER_LABELS } from '../../shared/constants.js';
import type { ChatAiProvider } from '../../shared/constants.js';
import { api } from '../lib/api.js';

export function useAiProvider(enabled: boolean) {
  const [providers, setProviders] = useState<ChatAiProvider[]>([]);
  const [nvidiaTrial, setNvidiaTrial] = useState(false);
  const [selected, selectProvider] = useState<ChatAiProvider>('groq');

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    void api.get<{ providers: ChatAiProvider[]; nvidiaTrial?: boolean }>('/api/ai/chat/options', { signal: controller.signal })
      .then(({ providers, nvidiaTrial }) => {
        if (controller.signal.aborted) return;
        setProviders(providers);
        setNvidiaTrial(nvidiaTrial ?? false);
      })
      .catch(() => {
        if (!controller.signal.aborted) setProviders([]);
      });
    return () => controller.abort();
  }, [enabled]);

  const provider = providers.includes(selected) ? selected : providers[0];
  return { providers, provider, selectProvider, nvidiaTrial };
}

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
  if (providers.length === 0) return null;

  return (
    <div className="chat-provider-options" role="group" aria-label={label}>
      {providers.map((name) => (
        <button
          key={name}
          type="button"
          className="chat-mode"
          disabled={disabled}
          aria-pressed={provider === name}
          onClick={() => onSelect(name)}
        >
          <span className={`chat-provider-mark chat-provider-mark--${name}`} aria-hidden="true">
            {CHAT_AI_PROVIDER_LABELS[name][0]}
          </span>
          {CHAT_AI_PROVIDER_LABELS[name]}
        </button>
      ))}
    </div>
  );
}
