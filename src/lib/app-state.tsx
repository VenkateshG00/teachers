/**
 * Session and workspace state.
 *
 * One place owns "who is signed in, what may they do, and is the device online".
 * Screens read it; nothing else derives it independently.
 *
 * The account-switch guard lives here (brief: "clear it on sign-out or account
 * switch"): whenever the signed-in user id changes from a previously seen one,
 * the previous account's offline downloads are cleared before the new session is
 * exposed to any screen.
 */

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { api } from './api.js';
import { loadPublicConfig, getSession, onAuthChange, signOut as authSignOut } from './auth.js';
import type { PublicConfig } from './auth.js';
import { clearAccount } from './offline.js';
import type { Role, MembershipStatus, Language } from '../../shared/constants.js';

export interface MeResponse {
  user: {
    id: string;
    email: string | null;
    displayName: string;
    preferredLanguage: Language;
    onboarded: boolean;
  };
  membership: { workspaceId: string; role: Role; status: MembershipStatus };
  workspace: {
    id: string;
    name: string;
    timezone: string;
    teaching_days: string[];
    default_language: Language;
  } | null;
  capabilities: { database: boolean; ai: boolean; push: boolean };
}

export type SessionPhase =
  | 'loading'
  | 'unconfigured'
  | 'signed_out'
  | 'needs_onboarding'
  | 'needs_new_password'
  | 'suspended'
  | 'not_a_member'
  | 'ready'
  | 'error';

interface AppStateValue {
  readonly phase: SessionPhase;
  readonly config: PublicConfig | null;
  readonly me: MeResponse | null;
  readonly online: boolean;
  readonly errorMessage: string | null;
  readonly refresh: () => Promise<void>;
  readonly signOut: () => Promise<void>;
  readonly setLanguage: (language: Language) => void;
  readonly language: Language;
}

const AppStateContext = createContext<AppStateValue | null>(null);

const LAST_USER_KEY = 'lessonwell.lastUserId';

export function AppStateProvider({ children }: { children: ReactNode }): ReactNode {
  const [phase, setPhase] = useState<SessionPhase>('loading');
  const [config, setConfig] = useState<PublicConfig | null>(null);
  const [me, setMe] = useState<MeResponse | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [online, setOnline] = useState<boolean>(() => navigator.onLine);
  const [language, setLanguageState] = useState<Language>('en');
  const loadingRef = useRef(false);
  /*
   * Set when a load is dropped because another was already running, and acted
   * on in the finally block below.
   *
   * `detectSessionInUrl` means the magic-link session is established
   * asynchronously, so SIGNED_IN can fire while the initial load is still in
   * flight. The old guard returned early and nothing rescheduled it, leaving
   * the app on the sign-in screen until the teacher reloaded by hand.
   */
  const reloadRequested = useRef(false);

  /* ------------------------------------------------- connectivity */
  useEffect(() => {
    const goOnline = (): void => setOnline(true);
    const goOffline = (): void => setOnline(false);
    window.addEventListener('online', goOnline);
    window.addEventListener('offline', goOffline);
    return () => {
      window.removeEventListener('online', goOnline);
      window.removeEventListener('offline', goOffline);
    };
  }, []);

  /**
   * Clears a previous account's downloads when the signed-in user changes.
   * Runs before the new session is published, so a screen never renders with the
   * previous teacher's cached material still present.
   */
  const handleAccountSwitch = useCallback(async (userId: string | null): Promise<void> => {
    const previous = localStorage.getItem(LAST_USER_KEY);
    if (previous && previous !== userId) {
      try {
        await clearAccount(previous);
      } catch {
        // Clearing is best effort; the per-account key prefix already prevents
        // the new user from reading the old records.
      }
    }
    if (userId) localStorage.setItem(LAST_USER_KEY, userId);
    else localStorage.removeItem(LAST_USER_KEY);
  }, []);

  const load = useCallback(async (): Promise<void> => {
    if (loadingRef.current) {
      reloadRequested.current = true;
      return;
    }
    loadingRef.current = true;

    /*
     * One attempt. The loop below repeats it if an auth change arrived while
     * it was running, rather than calling `load` recursively — a self-reference
     * inside useCallback defeats memoisation.
     */
    const attempt = async (): Promise<void> => {
    try {
      const publicConfig = await loadPublicConfig();
      setConfig(publicConfig);

      if (!publicConfig.capabilities.database) {
        setPhase('unconfigured');
        return;
      }

      const session = await getSession();
      if (!session) {
        await handleAccountSwitch(null);
        setMe(null);
        setPhase('signed_out');
        return;
      }

      await handleAccountSwitch(session.user.id);

      let profile: MeResponse;
      try {
        profile = await api.get<MeResponse>('/api/me');
      } catch (caught) {
        // An invited teacher whose account already existed is not yet linked to
        // the workspace. Claiming is safe and idempotent, so try once before
        // showing them a dead end.
        if ((caught as { code?: string }).code !== 'not_a_member') throw caught;
        const claim = await api.post<{ claimed: boolean }>('/api/claim-invitation', {});
        if (!claim.claimed) throw caught;
        profile = await api.get<MeResponse>('/api/me');
      }
      setMe(profile);
      setLanguageState(profile.user.preferredLanguage);

      if (profile.membership.status === 'suspended') setPhase('suspended');
      else if (!profile.user.onboarded) setPhase('needs_onboarding');
      else setPhase('ready');
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Something went wrong.';
      const code = (error as { code?: string }).code;

      if (code === 'account_suspended') {
        setPhase('suspended');
      } else if (code === 'not_a_member') {
        setPhase('not_a_member');
      } else if (code === 'unauthenticated' || code === 'session_expired') {
        setPhase('signed_out');
      } else {
        setErrorMessage(message);
        setPhase('error');
      }
    }
    };

    try {
      // Repeat while a change arrived mid-flight. Bounded, so a storm of auth
      // events cannot spin here forever.
      let guard = 0;
      do {
        reloadRequested.current = false;
        await attempt();
        guard += 1;
      } while (reloadRequested.current && guard < 3);
    } finally {
      loadingRef.current = false;
    }
  }, [handleAccountSwitch]);

  useEffect(() => {
    void load();
  }, [load]);

  /* ------------------------------------------- react to auth changes */
  useEffect(() => {
    let dispose: (() => void) | undefined;
    void onAuthChange((_session, event) => {
      /*
       * A recovery link lands here BEFORE the ordinary `load()` below ever
       * runs, and must not fall through to it: `load()` would see a normal
       * signed-in session, skip straight to 'ready', and the teacher who just
       * opened a password-reset email would be looking at Today with no idea
       * the link did anything. This is what turns "a session now exists"
       * and "a session now exists because of a reset link" into two
       * different answers.
       */
      if (event === 'PASSWORD_RECOVERY') {
        setPhase('needs_new_password');
        return;
      }
      void load();
    }).then((unsubscribe) => {
      dispose = unsubscribe;
    });
    return () => dispose?.();
  }, [load]);

  const signOut = useCallback(async (): Promise<void> => {
    const userId = me?.user.id;
    // Downloads go before the session does, so a teacher who signs out on a
    // shared phone leaves nothing behind even if the next step fails.
    if (userId) {
      try {
        await clearAccount(userId);
      } catch {
        /* best effort */
      }
    }
    localStorage.removeItem(LAST_USER_KEY);
    await authSignOut();
    setMe(null);
    setPhase('signed_out');
  }, [me]);

  const setLanguage = useCallback((next: Language) => {
    setLanguageState(next);
    void api.patch('/api/me', { preferredLanguage: next }).catch(() => {
      // A preference failing to persist should not interrupt the lesson in
      // progress; it will be retried next time the teacher changes it.
    });
  }, []);

  const value = useMemo<AppStateValue>(
    () => ({
      phase,
      config,
      me,
      online,
      errorMessage,
      refresh: load,
      signOut,
      setLanguage,
      language,
    }),
    [phase, config, me, online, errorMessage, load, signOut, setLanguage, language],
  );

  return <AppStateContext.Provider value={value}>{children}</AppStateContext.Provider>;
}

export function useAppState(): AppStateValue {
  const value = useContext(AppStateContext);
  if (!value) throw new Error('useAppState must be used inside AppStateProvider');
  return value;
}

/** The signed-in teacher. Throws if called outside a ready session. */
export function useMe(): MeResponse {
  const { me } = useAppState();
  if (!me) throw new Error('useMe requires a signed-in session');
  return me;
}
