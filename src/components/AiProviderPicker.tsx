import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { CHAT_AI_PROVIDERS, CHAT_AI_PROVIDER_LABELS } from '../../shared/constants.js';
import type { ChatAiProvider } from '../../shared/constants.js';
import { Link } from '../lib/router.js';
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
  onSetup,
}: {
  providers: ChatAiProvider[];
  provider: ChatAiProvider | undefined;
  onSelect: (provider: ChatAiProvider) => void;
  disabled?: boolean;
  label?: string;
  onSetup?: () => void;
}): ReactNode {
  return (
    <div className="chat-provider-options" role="group" aria-label={label}>
      {CHAT_AI_PROVIDERS.map((name) => {
        const available = providers.includes(name);
        const mark = (
          <span className={`chat-provider-mark chat-provider-mark--${name}`} aria-hidden="true">
            {CHAT_AI_PROVIDER_LABELS[name][0]}
          </span>
        );
        if (name === 'nvidia' && !available && !disabled) {
          return (
            <Link
              key={name}
              className="chat-mode chat-provider-setup"
              to="/settings?ai=nvidia"
              onClick={onSetup}
              aria-label="Set up NVIDIA"
            >
              {mark} NVIDIA <span className="text-muted">Set up</span>
            </Link>
          );
        }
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
