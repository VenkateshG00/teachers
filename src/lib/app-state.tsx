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
import { api, ApiClientError } from './api.js';
import {
  loadPublicConfig,
  sessionState,
  getAccessToken,
  within,
  rememberForOffline,
  recallForOffline,
  forgetOffline,
  onAuthChange,
  signOut as authSignOut,
  inspectAuthLink,
  acceptAuthLink as authAcceptLink,
  dismissAuthLink as authDismissLink,
  hasPendingAuthLink,
  currentImpersonation,
  beginImpersonation as authBeginImpersonation,
  stopImpersonation as authStopImpersonation,
} from './auth.js';
import type { AuthArrival, OfflineRecord, PublicConfig, SessionState } from './auth.js';
import { owesPassword, requirePassword } from './auth-links.js';
import { clearAccount } from './offline.js';
import { deviceSubscription, releaseSubscription } from './push.js';
import type { Role, MembershipStatus, Language } from '../../shared/constants.js';

export interface MeResponse {
  user: {
    id: string;
    email: string | null;
    displayName: string;
    preferredLanguage: Language;
    onboarded: boolean;
    homeLatitude: number | null;
    homeLongitude: number | null;
    homeLocationLabel: string;
  };
  membership: { workspaceId: string; role: Role; status: MembershipStatus };
  workspace: {
    id: string;
    name: string;
    timezone: string;
    teaching_days: string[];
    default_language: Language;
    latitude: number | null;
    longitude: number | null;
    location_label: string;
  } | null;
  capabilities: { database: boolean; ai: boolean; push: boolean };
}

export type SessionPhase =
  | 'loading'
  | 'unconfigured'
  | 'signed_out'
  | 'auth_link'
  | 'needs_onboarding'
  | 'needs_new_password'
  | 'suspended'
  | 'not_a_member'
  | 'ready'
  /** No server. Only what is saved on this device is shown. */
  | 'offline'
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
  /** Set only in the `auth_link` phase. */
  readonly authLink: AuthArrival | null;
  readonly acceptAuthLink: () => Promise<void>;
  readonly dismissAuthLink: () => Promise<void>;
  /** Set only while an administrator is signed in AS a teacher. */
  readonly impersonating: { teacherId: string; displayName: string } | null;
  readonly beginImpersonating: (tokenHash: string, teacherId: string, displayName: string) => Promise<void>;
  readonly stopImpersonating: () => Promise<void>;
}

const AppStateContext = createContext<AppStateValue | null>(null);

const LAST_USER_KEY = 'lessonwell.lastUserId';

const UNREACHABLE_CODES = ['network', 'offline', 'upstream_unavailable', 'internal_error'];

function isUnreachable(error: unknown): boolean {
  const { code, status } = error as { code?: string; status?: number };
  return (code !== undefined && UNREACHABLE_CODES.includes(code)) || (status ?? 0) >= 500;
}

/**
 * Just enough of a profile for Downloads and Class Mode, which read the account
 * id. Nothing else here came from the server, and the offline screen shows none
 * of it.
 */
function offlineProfile(kept: OfflineRecord): MeResponse {
  return {
    user: {
      id: kept.userId,
      email: null,
      displayName: '',
      preferredLanguage: kept.language,
      onboarded: true,
      homeLatitude: null,
      homeLongitude: null,
      homeLocationLabel: '',
    },
    membership: { workspaceId: '', role: 'teacher', status: 'active' },
    workspace: null,
    capabilities: { database: true, ai: false, push: false },
  };
}

export function AppStateProvider({ children }: { children: ReactNode }): ReactNode {
  const [phase, setPhase] = useState<SessionPhase>('loading');
  const [config, setConfig] = useState<PublicConfig | null>(null);
  const [me, setMe] = useState<MeResponse | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [online, setOnline] = useState<boolean>(() => navigator.onLine);
  const [language, setLanguageState] = useState<Language>('en');
  const [authLink, setAuthLink] = useState<AuthArrival | null>(null);
  const [impersonating, setImpersonating] = useState<{ teacherId: string; displayName: string } | null>(
    () => currentImpersonation(),
  );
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
  /* Whose live screens are showing, so a failed re-check does not take them away. */
  const liveUser = useRef<string | null>(null);
  const showingOffline = useRef(false);
  const listen = useRef<() => void>(() => {});

  /**
   * Clears a previous account's downloads when a different user signs in.
   * Runs before the new session is published, so a screen never renders with the
   * previous teacher's cached material still present.
   *
   * Only for a different user. Merely finding no session proves nothing about
   * whose phone this is next, and the records are scoped to their account.
   */
  const handleAccountSwitch = useCallback(async (userId: string): Promise<void> => {
    /*
     * An administrator's own browser, signed in as a teacher on purpose. This
     * is the SAME device switching identity, not a different person's device
     * picking up where someone left off -- the one case this guard exists
     * to catch -- so neither the wipe below nor `LAST_USER_KEY` runs for it.
     * Leaving `LAST_USER_KEY` untouched (still the administrator's own id)
     * is what makes the return trip, once `stopImpersonating` restores their
     * session, equally a no-op: `previous` already matches.
     */
    if (currentImpersonation()?.teacherId === userId) return;

    const previous = localStorage.getItem(LAST_USER_KEY);
    const kept = recallForOffline();
    if (kept && kept.userId !== userId) forgetOffline();
    if (previous && previous !== userId) {
      await releaseSubscription(await deviceSubscription(), null);
      try {
        await clearAccount(previous);
      } catch {
        // Clearing is best effort; the per-account key prefix already prevents
        // the new user from reading the old records.
      }
    }
    localStorage.setItem(LAST_USER_KEY, userId);
  }, []);

  /** Ends offline access for an account the app has learnt may not come in. */
  const shut = useCallback((next: SessionPhase): void => {
    forgetOffline();
    liveUser.current = null;
    showingOffline.current = false;
    // Class Mode renders for anyone with a profile, ahead of the refusal
    // screens, so a refused account must not keep one.
    setMe(null);
    setPhase(next);
  }, []);

  /**
   * Shows what is saved on this device, if the account it was kept for is still
   * the one signed in. Suspension cannot be learnt here: it is only known once
   * the server has been asked.
   */
  const openOffline = useCallback(async (): Promise<boolean> => {
    const kept = recallForOffline();
    if (!kept || owesPassword(kept.userId)) return false;
    // Not waited for: an expired token takes supabase-js a long while to give
    // up on, and a class is waiting. The stored session is checked if it can be.
    const stored = await within<SessionState>(1_500, sessionState(), { kind: 'unreachable' });
    if (stored.kind === 'none') return false;
    if (stored.kind === 'session' && stored.session.user.id !== kept.userId) return false;
    showingOffline.current = true;
    setConfig(kept.config);
    setMe(offlineProfile(kept));
    setLanguageState(kept.language);
    setPhase('offline');
    return true;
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
    let userId: string | null = null;
    try {
      // With no signal at all there is nothing to wait for.
      if (!navigator.onLine && !liveUser.current && !hasPendingAuthLink()) {
        if (await openOffline()) return;
      }

      const publicConfig = await loadPublicConfig();
      setConfig(publicConfig);

      if (!publicConfig.capabilities.database) {
        setPhase('unconfigured');
        return;
      }

      listen.current();

      // Ahead of the session: a link may be for somebody else than the one
      // signed in, and must be answered before either account is shown.
      const arrived = await inspectAuthLink();
      setAuthLink(arrived);
      if (arrived) {
        setMe(null);
        setPhase('auth_link');
        return;
      }

      const kept = recallForOffline();
      // supabase-js retries a refresh it cannot send for about 25 seconds.
      const state = await within<SessionState>(8_000, sessionState(), { kind: 'unreachable' });
      if (state.kind === 'unreachable') {
        throw new ApiClientError('network', 'Could not reach the sign-in service.');
      }
      if (state.kind === 'none') {
        // A device with nobody signed in should be getting nobody's reminders.
        // The downloads stay: see handleAccountSwitch.
        if (localStorage.getItem(LAST_USER_KEY)) {
          await releaseSubscription(await deviceSubscription(), null);
        }
        shut('signed_out');
        return;
      }

      const { session } = state;
      userId = session.user.id;
      await handleAccountSwitch(userId);

      let profile: MeResponse;
      try {
        // Sooner given up on when there is something to fall back to.
        profile = await api.get<MeResponse>('/api/me', kept ? { timeoutMs: 8_000 } : {});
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
      showingOffline.current = false;
      // Resynced on every successful load, not only right after the button
      // click that started one: a reload in the same tab reads it from
      // `sessionStorage` exactly the same way.
      setImpersonating(currentImpersonation());

      if (profile.membership.status === 'suspended') shut('suspended');
      else if (owesPassword(userId)) setPhase('needs_new_password');
      else {
        liveUser.current = userId;
        if (!profile.user.onboarded) setPhase('needs_onboarding');
        else {
          rememberForOffline(userId, profile.user.preferredLanguage);
          setPhase('ready');
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Something went wrong.';
      const code = (error as { code?: string }).code;

      if (isUnreachable(error) && !hasPendingAuthLink()) {
        // Screens already in use stay, under the offline banner. Switching
        // would throw away whatever the teacher is in the middle of.
        if (liveUser.current && (userId === null || userId === liveUser.current)) return;
        if (await openOffline()) return;
      }

      if (code === 'account_suspended') {
        shut('suspended');
      } else if (code === 'not_a_member') {
        shut('not_a_member');
      } else if (code === 'unauthenticated' || code === 'session_expired') {
        shut('signed_out');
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
  }, [handleAccountSwitch, openOffline, shut]);

  /* ------------------------------------------------- connectivity */
  useEffect(() => {
    const goOnline = (): void => {
      setOnline(true);
      if (showingOffline.current) void load();
    };
    const goOffline = (): void => setOnline(false);
    window.addEventListener('online', goOnline);
    window.addEventListener('offline', goOffline);
    return () => {
      window.removeEventListener('online', goOnline);
      window.removeEventListener('offline', goOffline);
    };
  }, [load]);

  useEffect(() => {
    void load();
  }, [load]);

  /* ------------------------------------------- react to auth changes */
  useEffect(() => {
    let dispose: (() => void) | undefined;
    let pending = false;
    let stopped = false;
    /*
     * Retried by load(): started with no connection and nothing kept, there is
     * no configuration yet to subscribe with.
     */
    listen.current = () => {
      if (dispose || pending || stopped) return;
      pending = true;
      void onAuthChange((session, event) => {
        /*
         * Only a reset link requested with PKCE still raises this. It is recorded
         * rather than shown directly, so that `load()` -- including one already
         * running -- arrives at the new-password screen instead of overwriting it.
         */
        if (event === 'PASSWORD_RECOVERY' && session) requirePassword(session.user.id);
        void load();
      })
        .then((unsubscribe) => {
          if (stopped) unsubscribe();
          else dispose = unsubscribe;
        })
        .catch(() => undefined)
        .finally(() => {
          pending = false;
        });
    };
    listen.current();
    return () => {
      stopped = true;
      dispose?.();
    };
  }, [load]);

  const beginImpersonating = useCallback(
    async (tokenHash: string, teacherId: string, displayName: string): Promise<void> => {
      await authBeginImpersonation(tokenHash, teacherId, displayName);
      setImpersonating({ teacherId, displayName });
      setPhase('loading');
      await load();
    },
    [load],
  );

  const stopImpersonating = useCallback(async (): Promise<void> => {
    await authStopImpersonation();
    setImpersonating(null);
    setPhase('loading');
    await load();
  }, [load]);

  const signOut = useCallback(async (): Promise<void> => {
    /*
     * "Sign out", while impersonating, must not run the teacher-targeted
     * steps below at all -- clearing HER downloads and releasing HER push
     * subscription from the administrator's own browser is exactly the harm
     * `stopImpersonating` exists to avoid. Every "Sign out" button in the app
     * calls this one function, including the one on the suspended screen, so
     * this is also how an administrator escapes back to their own account if
     * the teacher they are viewing turns out to be suspended mid-session.
     */
    if (impersonating) return stopImpersonating();

    const userId = me?.user.id ?? localStorage.getItem(LAST_USER_KEY);
    // Downloads go first, ahead of anything that waits on the network, so a
    // teacher who signs out on a shared phone leaves nothing behind even if a
    // later step stalls or the app is closed.
    if (userId) {
      try {
        await clearAccount(userId);
      } catch {
        /* best effort */
      }
    }
    forgetOffline();
    liveUser.current = null;
    showingOffline.current = false;
    // The server row can only be deleted while there is still a session.
    const token = navigator.onLine
      ? await within(3_000, getAccessToken().catch(() => null), null)
      : null;
    await releaseSubscription(await deviceSubscription(), token);
    localStorage.removeItem(LAST_USER_KEY);
    await authSignOut();
    setMe(null);
    setPhase('signed_out');
  }, [me, impersonating, stopImpersonating]);

  const acceptAuthLink = useCallback(async (): Promise<void> => {
    await authAcceptLink();
    await load();
  }, [load]);

  const dismissAuthLink = useCallback(async (): Promise<void> => {
    authDismissLink();
    setPhase('loading');
    await load();
  }, [load]);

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
      // The offline screen is only up because the server could not be reached,
      // whatever the browser believes about the wifi.
      online: online && phase !== 'offline',
      errorMessage,
      refresh: load,
      signOut,
      setLanguage,
      language,
      authLink,
      acceptAuthLink,
      dismissAuthLink,
      impersonating,
      beginImpersonating,
      stopImpersonating,
    }),
    [
      phase,
      config,
      me,
      online,
      errorMessage,
      load,
      signOut,
      setLanguage,
      language,
      authLink,
      acceptAuthLink,
      dismissAuthLink,
      impersonating,
      beginImpersonating,
      stopImpersonating,
    ],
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
