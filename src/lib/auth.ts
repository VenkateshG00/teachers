/**
 * Authentication, via Supabase Auth in the browser.
 *
 * supabase-js handles the awkward parts correctly — magic-link callbacks, token
 * refresh, cross-tab session sync — so it owns the session. Everything else in the
 * app only ever asks it for the current access token and sends that to our own API.
 *
 * The anon key is public by design: it grants nothing on its own, because every
 * table is behind RLS. The service-role key is never present in the browser bundle
 * (security check 14) — it exists only as a Worker secret.
 */

import { createClient, isAuthRetryableFetchError } from '@supabase/supabase-js';
import type { Session, SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { LANGUAGES } from '../../shared/constants.js';
import type { Language } from '../../shared/constants.js';
import { clearPasswordOwed, readAuthLink, requirePassword } from './auth-links.js';
import type { AuthLink, LinkProblem, LinkType } from './auth-links.js';
import { deviceSubscription, releaseSubscription } from './push.js';
import { withRequestTimeout } from './request-timeout.js';

/**
 * Validated rather than asserted. This arrives over the network, and a response
 * shaped differently from what we expect should fail here with a clear message
 * rather than surface later as an undefined property in an unrelated screen.
 */
const PublicConfigSchema = z.object({
  appName: z.string(),
  timezone: z.string(),
  supabaseUrl: z.string().nullable(),
  supabaseAnonKey: z.string().nullable(),
  capabilities: z.object({
    database: z.boolean(),
    ai: z.boolean(),
    push: z.boolean(),
  }),
  vapidPublicKey: z.string().nullable(),
});

export type PublicConfig = z.infer<typeof PublicConfigSchema>;

let client: SupabaseClient | null = null;
let publicConfig: PublicConfig | null = null;
let sessionKey: string | null = null;
/* Outlives the stored record, so that signing out with no signal still works. */
let keptConfig: PublicConfig | null = null;

/* supabase-js's own default, named here so that sign-out can remove it. */
const storageKeyFor = (supabaseUrl: string): string =>
  `sb-${new URL(supabaseUrl).hostname.split('.')[0]}-auth-token`;

/*
 * Read and scrubbed as this module is first imported: before the configuration
 * request, before React renders and before supabase-js sees the address. They
 * are then held only in memory and never logged, and the address bar no longer
 * shows them. That does not guarantee the browser's history never recorded the
 * full address: it was visited before any of our code ran. The price of holding
 * them in memory is that a reload before "Continue" loses them.
 */
let arrival: AuthLink | null = takeAuthLink();

function takeAuthLink(): AuthLink | null {
  if (typeof window === 'undefined') return null;
  const { link, cleaned } = readAuthLink(window.location.href);
  if (cleaned !== null) window.history.replaceState(window.history.state, '', cleaned);
  return link;
}

/* ------------------------------------------------------ what is kept offline */

/*
 * What it takes to open the downloads with no signal: whose they are, the
 * language the screen was in, and the public configuration that supabase-js
 * cannot be built without. No token, name or address. supabase-js alone keeps
 * the session.
 *
 * One record, naming one account. It is removed on sign-out, on an account
 * switch, and whenever the app learns that account may not come in.
 */
const OFFLINE_KEY = 'lessonwell.offline';

const OfflineRecordSchema = z.object({
  userId: z.string(),
  language: z.enum(LANGUAGES),
  config: PublicConfigSchema,
});

export type OfflineRecord = z.infer<typeof OfflineRecordSchema>;

export function rememberForOffline(userId: string, language: Language): void {
  const config = getPublicConfig();
  if (!config) return;
  try {
    localStorage.setItem(OFFLINE_KEY, JSON.stringify({ userId, language, config }));
  } catch {
    // Storage full or blocked: the app still works with a connection.
  }
}

export function recallForOffline(): OfflineRecord | null {
  try {
    const parsed = OfflineRecordSchema.safeParse(
      JSON.parse(localStorage.getItem(OFFLINE_KEY) ?? 'null'),
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function forgetOffline(): void {
  localStorage.removeItem(OFFLINE_KEY);
}

/** `fallback` if `work` has not answered in time. The work itself carries on. */
export async function within<T>(ms: number, work: Promise<T>, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Loads the public configuration from the Worker rather than from build-time
 * environment variables. That way the deployed Worker is the single source of
 * truth for which project it talks to, and a rebuilt client cannot drift from it.
 *
 * With no connection, the copy kept for offline use is returned. It is not
 * memoised, so the next call asks the Worker again.
 */
export async function loadPublicConfig(): Promise<PublicConfig> {
  if (publicConfig) return publicConfig;
  try {
    const parsed = await withRequestTimeout(8_000, async (signal) => {
      const response = await fetch('/api/config', { credentials: 'omit', signal });
      if (!response.ok) throw new Error('Could not load application configuration.');
      return PublicConfigSchema.safeParse(await response.json());
    });
    if (!parsed.success) {
      throw new Error('The server returned an unexpected configuration response.');
    }
    publicConfig = parsed.data;
    return publicConfig;
  } catch (error) {
    keptConfig = recallForOffline()?.config ?? keptConfig;
    if (keptConfig) return keptConfig;
    throw error;
  }
}

export function getPublicConfig(): PublicConfig | null {
  return publicConfig ?? keptConfig ?? recallForOffline()?.config ?? null;
}

export async function getSupabase(): Promise<SupabaseClient> {
  if (client) return client;
  const config = await loadPublicConfig();
  if (!config.supabaseUrl || !config.supabaseAnonKey) {
    throw new Error('This deployment has not been connected to a database yet.');
  }
  // Checked again: callers that arrived during the await would each build a
  // client, and two of them race to exchange the same single-use code.
  if (client) return client;
  sessionKey = storageKeyFor(config.supabaseUrl);
  client = createClient(config.supabaseUrl, config.supabaseAnonKey, {
    auth: {
      storageKey: sessionKey,
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: true,
      flowType: 'pkce',
    },
  });
  return client;
}

/** What the person has to be told, or asked, before the link goes any further. */
export type AuthArrival = { readonly signedInEmail: string | null } & (
  | { readonly kind: 'confirm'; readonly type: LinkType; readonly email: string }
  | { readonly kind: 'problem'; readonly reason: LinkProblem }
);

/**
 * Null when there is nothing to say and the app should simply start.
 *
 * Asking before signing in is the defence against a link built from somebody
 * else's tokens: opened on a teacher's phone it would otherwise put them inside
 * a stranger's account without a word, typing a password into it. It also stops
 * a link replacing whoever is already signed in on a shared device.
 */
export async function inspectAuthLink(): Promise<AuthArrival | null> {
  if (!arrival) return null;
  const supabase = await getSupabase();
  // Held locally and compared before writing back: the person can answer the
  // link while a load started by an auth event is still in here.
  let link: AuthLink = arrival;

  if (link.kind === 'code') {
    // supabase-js removes `code` from the address once it has exchanged it. One
    // still there was spent, or asked for in a browser holding the verifier.
    await supabase.auth.initialize();
    const url = new URL(window.location.href);
    if (!url.searchParams.has('code')) {
      arrival = null;
      return null;
    }
    url.searchParams.delete('code');
    url.searchParams.delete('sb_flow_id');
    window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}`);
    link = arrival = { kind: 'problem', reason: 'other_browser' };
  }

  const session = await getSession();
  if (link.kind === 'tokens') {
    // Verified by the auth server; nothing is stored until the person agrees.
    const account = await linkAccount(link.accessToken);
    if (account) {
      return {
        kind: 'confirm',
        type: link.type,
        email: account.email,
        signedInEmail:
          session && session.user.id !== account.id ? (session.user.email ?? null) : null,
      };
    }
    const expired = { kind: 'problem', reason: 'expired' } as const;
    if (arrival === link) arrival = expired;
    link = expired;
  }
  if (link.kind !== 'problem') return null;
  return { kind: 'problem', reason: link.reason, signedInEmail: session?.user.email ?? null };
}

/** The person has said the account named is theirs. */
export async function acceptAuthLink(): Promise<void> {
  if (arrival?.kind !== 'tokens') return;
  const link = arrival;
  const supabase = await getSupabase();
  const account = await linkAccount(link.accessToken);
  if (!account) {
    arrival = { kind: 'problem', reason: 'expired' };
    return;
  }

  // Nobody is signed out first: setSession replaces this only if it succeeds.
  const previous = await getSession();

  // Also before: that load unsubscribes this device, and the server row can only
  // be named while the subscription can still be read.
  const subscription =
    previous && previous.user.id !== account.id ? await deviceSubscription() : null;

  // Before setSession, whose SIGNED_IN event starts a load that reads this.
  requirePassword(account.id);
  const { error } = await supabase.auth.setSession({
    access_token: link.accessToken,
    refresh_token: link.refreshToken,
  });
  if (error) {
    clearPasswordOwed();
    // On `session_not_found` supabase-js has removed the stored session, even
    // though it was somebody else's token that failed. Put theirs back.
    if (previous && !(await getSession())) {
      await supabase.auth.setSession({
        access_token: previous.access_token,
        refresh_token: previous.refresh_token,
      });
    }
    if (!isRefusal(error)) throw new Error(friendlyAuthMessage(error.message));
    arrival = { kind: 'problem', reason: 'expired' };
    return;
  }
  // Now revoke the replaced session: `local` leaves that person's other devices.
  if (previous && previous.user.id !== account.id) {
    await releaseSubscription(subscription, previous.access_token);
    await supabase.auth.admin.signOut(previous.access_token, 'local');
  }
  arrival = null;
}

export function hasPendingAuthLink(): boolean {
  return arrival !== null;
}

export function dismissAuthLink(): void {
  arrival = null;
}

/**
 * A client that stores nothing, for requests that must not touch the signed-in
 * session.
 */
async function isolatedClient(): Promise<SupabaseClient> {
  const config = await loadPublicConfig();
  return createClient(config.supabaseUrl!, config.supabaseAnonKey!, {
    auth: {
      flowType: 'implicit',
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
      storageKey: 'lessonwell.isolated',
    },
  });
}

/*
 * The answers that mean the token itself is no good. Anything else -- offline, a
 * rate limit, a failing server -- says nothing about the link, so it is kept.
 */
function isRefusal(error: { status?: number | undefined }): boolean {
  return [400, 401, 403, 404].includes(error.status ?? 0);
}

/**
 * Asks the auth server who a link's token belongs to; null if it will not say.
 *
 * Never on the main client: supabase-js answers `session_not_found` -- a spent
 * link -- by removing the STORED session, signing out whoever else is using the
 * device.
 */
async function linkAccount(accessToken: string): Promise<{ id: string; email: string } | null> {
  const { data, error } = await (await isolatedClient()).auth.getUser(accessToken);
  // Thrown, so the link survives for "Try again".
  if (error && !isRefusal(error)) throw new Error(friendlyAuthMessage(error.message));
  return data.user?.email ? { id: data.user.id, email: data.user.email } : null;
}

export async function getSession(): Promise<Session | null> {
  const supabase = await getSupabase();
  const { data } = await supabase.auth.getSession();
  return data.session;
}

export type SessionState =
  | { readonly kind: 'session'; readonly session: Session }
  /** Signed out, or the server has refused the session. */
  | { readonly kind: 'none' }
  /** Expired, and the server cannot be asked. The session is still stored. */
  | { readonly kind: 'unreachable' };

/**
 * `getSession()` answers null both for "signed out" and for "could not
 * refresh", and treating the second as the first deleted a teacher's downloads
 * whenever the sign-in service was out of reach.
 */
export async function sessionState(): Promise<SessionState> {
  const supabase = await getSupabase();
  const { data, error } = await supabase.auth.getSession();
  if (data.session) return { kind: 'session', session: data.session };
  return { kind: error && isAuthRetryableFetchError(error) ? 'unreachable' : 'none' };
}

export async function getAccessToken(): Promise<string | null> {
  // getSession() refreshes an expired token transparently, so callers never have
  // to think about expiry.
  const session = await getSession();
  return session?.access_token ?? null;
}

export async function signInWithPassword(email: string, password: string): Promise<void> {
  const supabase = await getSupabase();
  const { error } = await supabase.auth.signInWithPassword({ email, password });
  if (error) throw new Error(friendlyAuthMessage(error.message));
  clearPasswordOwed();
}

export async function signInWithMagicLink(email: string): Promise<void> {
  const supabase = await getSupabase();
  const { error } = await supabase.auth.signInWithOtp({
    email,
    options: {
      emailRedirectTo: `${window.location.origin}/`,
      // Public registration is disabled: a link is only sent to an address that
      // already has an account, which an invitation creates.
      shouldCreateUser: false,
    },
  });
  // Keep the recovery confirmation identical for known and unknown email
  // addresses. An error-styled form would otherwise reveal the difference.
  if (error && !isUnknownSignInEmail(error.message)) {
    throw new Error(friendlyAuthMessage(error.message));
  }
}

/* --------------------------------------------------------- impersonation */

/**
 * A real session as a teacher, opened from an administrator's own browser.
 *
 * `POST /api/admin/teachers/:id/impersonate` (worker/routes/admin.ts) returns
 * a magic-link token the same shape a sign-in email would carry, never sent
 * anywhere. `verifyOtp` redeems it exactly as that email's link would: this
 * is an ordinary sign-in, not a simulation of one, which is the whole trade-off
 * the feature was built on (see the route's own comment).
 *
 * The administrator's OWN session is stashed first, in `sessionStorage` --
 * tab-scoped, gone when the tab closes, never `localStorage` -- so
 * `stopImpersonating` can put it back. Without this, ending the impersonated
 * session would leave the administrator signed out of their own account on
 * their own device, which is a worse failure than the one being fixed.
 */
const IMPERSONATION_KEY = 'lessonwell.impersonation';

interface ImpersonationRecord {
  readonly teacherId: string;
  readonly displayName: string;
  readonly adminSession: { access_token: string; refresh_token: string };
}

/** Null when nobody is being impersonated in this tab. */
export function currentImpersonation(): { teacherId: string; displayName: string } | null {
  try {
    const raw = sessionStorage.getItem(IMPERSONATION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as ImpersonationRecord;
    return { teacherId: parsed.teacherId, displayName: parsed.displayName };
  } catch {
    return null;
  }
}

export async function beginImpersonation(
  tokenHash: string,
  teacherId: string,
  displayName: string,
): Promise<void> {
  const supabase = await getSupabase();
  const {
    data: { session: adminSession },
  } = await supabase.auth.getSession();
  if (!adminSession) throw new Error('Your own session could not be read.');

  const record: ImpersonationRecord = {
    teacherId,
    displayName,
    adminSession: {
      access_token: adminSession.access_token,
      refresh_token: adminSession.refresh_token,
    },
  };
  // Written before redeeming the token: if the tab is closed between the two,
  // the stash is there to restore on the next load rather than lost with the
  // administrator's own session along with it.
  sessionStorage.setItem(IMPERSONATION_KEY, JSON.stringify(record));

  const { error } = await supabase.auth.verifyOtp({ token_hash: tokenHash, type: 'magiclink' });
  if (error) {
    sessionStorage.removeItem(IMPERSONATION_KEY);
    throw new Error(friendlyAuthMessage(error.message));
  }
}

/**
 * Ends the teacher's session and restores the administrator's own.
 *
 * Deliberately NOT the app's `signOut` (src/lib/app-state.tsx): that clears
 * this device's offline downloads and releases its push subscription for
 * whoever is signed in, which here would be the TEACHER's — exactly the data
 * an administrator opening this from their own browser must not touch.
 * `signOut` below (this file's own, plain Supabase sign-out) does neither.
 */
export async function stopImpersonation(): Promise<void> {
  const raw = sessionStorage.getItem(IMPERSONATION_KEY);
  sessionStorage.removeItem(IMPERSONATION_KEY);
  if (!raw) return;

  await signOut();

  const { adminSession } = JSON.parse(raw) as ImpersonationRecord;
  const supabase = await getSupabase();
  const { error } = await supabase.auth.setSession(adminSession);
  if (error) {
    throw new Error(
      'Could not return to your own account automatically. Sign in again from Settings.',
    );
  }
}

export async function setPassword(password: string): Promise<void> {
  const supabase = await getSupabase();
  const { error } = await supabase.auth.updateUser({ password });
  if (error) throw new Error(friendlyAuthMessage(error.message));
  clearPasswordOwed();
}

/**
 * Emails the SIGNED-IN account a password-reset link.
 *
 * Different from `setPassword` above, which changes the password of the
 * current session directly, and different from `signInWithMagicLink`, which
 * signs the holder of the email straight in. This exists for the person who
 * remembers their account but not their password, is already signed in on
 * one device, and wants a fresh one without retyping an old one nobody asked
 * for (Supabase's `updateUser` needs none) -- or who simply wants proof the
 * reset path works before they are the one locked out.
 *
 * Supabase sends the link to the email on the CURRENT session; there is no
 * address parameter, so this can never be pointed at anyone else's inbox.
 * `redirectTo` matches the magic-link redirect: it opens the app at `/`, where
 * the teacher confirms the account and chooses a new password through the same
 * `setPassword` call above.
 *
 * Requested WITHOUT a PKCE challenge, from a throwaway client that stores
 * nothing. With one, the link only worked in the browser that asked for it, and
 * a reset is exactly what gets opened somewhere else -- in the mail app's own
 * browser, or on another phone. The cost: whoever holds the email can use the
 * link, as is already true of a reset the office sends.
 */
export async function sendPasswordResetEmail(): Promise<void> {
  const supabase = await getSupabase();
  const {
    data: { session },
  } = await supabase.auth.getSession();
  const email = session?.user.email;
  if (!email) throw new Error('You need to be signed in to request a reset link.');

  const mailer = await isolatedClient();
  const { error } = await mailer.auth.resetPasswordForEmail(email, {
    redirectTo: `${window.location.origin}/`,
  });
  if (error) throw new Error(friendlyAuthMessage(error.message));
}

/* ------------------------------------------------------------------ MFA (TOTP) */

/**
 * Second-factor enrollment.
 *
 * WHY THIS EXISTS. The Worker refuses a privileged action when the account has
 * enrolled a factor and has not used it this session (`requirePrivileged`,
 * migration 0027). Until these four functions existed there was NO WAY to
 * enroll from inside LessonWell: `docs/SECURITY.md` told the owner to enable
 * TOTP in the Supabase dashboard, which turns the feature ON for the project
 * but does not enroll anybody. So the enforcement could never apply to a
 * single account, which is the same defect as a button that does nothing —
 * inverted.
 *
 * supabase-js owns the whole flow and the secret never reaches our code: the
 * QR code is an SVG the server returns, and `challengeAndVerify` is what
 * raises the session to aal2.
 */
export interface MfaEnrollment {
  readonly factorId: string;
  /** An <svg> string. Rendered via an <img> data URL, never injected as HTML. */
  readonly qrCode: string;
  /** For an authenticator that cannot scan: the same secret, typed by hand. */
  readonly secret: string;
}

export async function listMfaFactors(): Promise<{ id: string; verified: boolean }[]> {
  const supabase = await getSupabase();
  const { data, error } = await supabase.auth.mfa.listFactors();
  if (error) throw new Error(error.message);
  return (data?.all ?? []).map((factor) => ({
    id: factor.id,
    verified: factor.status === 'verified',
  }));
}

export async function startMfaEnrollment(): Promise<MfaEnrollment> {
  const supabase = await getSupabase();
  const { data, error } = await supabase.auth.mfa.enroll({
    factorType: 'totp',
    // Shown inside the authenticator app, so it should say which account.
    friendlyName: `LessonWell ${new Date().toISOString().slice(0, 10)}`,
  });
  if (error) throw new Error(error.message);
  return {
    factorId: data.id,
    qrCode: data.totp.qr_code,
    secret: data.totp.secret,
  };
}

/**
 * Confirms the six-digit code. On success the CURRENT session becomes aal2,
 * which is what `requirePrivileged` looks for.
 */
export async function confirmMfaEnrollment(factorId: string, code: string): Promise<void> {
  const supabase = await getSupabase();
  const { error } = await supabase.auth.mfa.challengeAndVerify({ factorId, code });
  if (error) throw new Error(error.message);
}

/**
 * The authenticator to ask for a code before this session may change the
 * password, or null if none is needed. A link signs in at the first level only.
 */
export async function mfaFactorOwed(): Promise<string | null> {
  const supabase = await getSupabase();
  const { data, error } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
  if (error) throw new Error(friendlyAuthMessage(error.message));
  if (data.nextLevel !== 'aal2' || data.currentLevel === 'aal2') return null;
  return (await listMfaFactors()).find((factor) => factor.verified)?.id ?? null;
}

/**
 * Removes a factor.
 *
 * Deliberately offered: an authenticator lives on one phone, and a teacher who
 * loses that phone while still signed in needs a way back that is not "ask the
 * owner to edit the database". Removing a factor is itself a privileged act,
 * which is why the screen asks for the current code first where one exists.
 */
export async function removeMfaFactor(factorId: string): Promise<void> {
  const supabase = await getSupabase();
  const { error } = await supabase.auth.mfa.unenroll({ factorId });
  if (error) throw new Error(error.message);
}

/**
 * Always ends with no session on this device.
 *
 * supabase-js's default sign-out revokes every device's session, and keeps the
 * local one when that request fails. So: ask for it, and where it cannot be had
 * remove the local session anyway. The other devices then stay signed in, and
 * this session's refresh token is not revoked on the server.
 */
export async function signOut(): Promise<void> {
  // Signing out of the new-password screen must not bring it back next time.
  clearPasswordOwed();
  const supabase = await getSupabase();
  if (navigator.onLine !== false) {
    const revoked = supabase.auth.signOut().catch(() => null);
    const result = await within(5_000, revoked, null);
    if (result && !result.error) return;
  }
  // Removed by hand first: with an expired token supabase-js spends many seconds
  // retrying a refresh before it will let go, and the app may be closed by then.
  if (sessionKey) {
    localStorage.removeItem(sessionKey);
    localStorage.removeItem(`${sessionKey}-user`);
  }
  // Tells this tab's listeners and any other tab.
  const told = supabase.auth.signOut({ scope: 'local' }).catch(() => null);
  await within(500, told, null);
}

export type AuthEvent =
  | 'INITIAL_SESSION'
  | 'SIGNED_IN'
  | 'SIGNED_OUT'
  | 'TOKEN_REFRESHED'
  | 'USER_UPDATED'
  | 'PASSWORD_RECOVERY'
  | 'MFA_CHALLENGE_VERIFIED';

/**
 * The event is now passed through, not just the session, and the one caller
 * that matters is `PASSWORD_RECOVERY`.
 *
 * supabase-js detects a recovery link's token in the URL automatically and
 * establishes a session from it -- which used to mean a teacher who opened a
 * reset email landed quietly on Today, with no sign the link had done
 * anything and no prompt to set the new password the whole email was for. The
 * event is how the app tells the two "I am signed in" cases apart.
 */
export async function onAuthChange(
  callback: (session: Session | null, event: AuthEvent) => void,
): Promise<() => void> {
  const supabase = await getSupabase();
  const { data } = supabase.auth.onAuthStateChange((event, session) =>
    callback(session, event),
  );
  return () => data.subscription.unsubscribe();
}

/**
 * Rewrites provider messages into something a teacher can act on, and avoids
 * confirming whether a particular address has an account (security check 24).
 */
function isUnknownSignInEmail(raw: string): boolean {
  const lower = raw.toLowerCase();
  return lower.includes('signups not allowed') || lower.includes('user not found');
}

function friendlyAuthMessage(raw: string): string {
  const lower = raw.toLowerCase();
  if (lower.includes('invalid login credentials')) {
    return 'That email address and password did not match. Please try again.';
  }
  if (isUnknownSignInEmail(raw)) {
    return 'If that address has an account, a sign-in link is on its way.';
  }
  if (lower.includes('rate limit') || lower.includes('too many')) {
    return 'Too many attempts. Please wait a few minutes and try again.';
  }
  if (lower.includes('should be different')) {
    return 'Choose a password you have not used for this account before.';
  }
  if (lower.includes('aal2')) {
    return 'Enter the code from your authenticator app before changing the password. Reload the page if you are not asked for it.';
  }
  if (lower.includes('password')) {
    return 'That password is not acceptable. Use at least eight characters.';
  }
  /*
   * A fetch that never reached Supabase.
   *
   * Worth its own sentence, because the generic message below hid a real
   * outage: a build shipped a Content-Security-Policy whose `connect-src` did
   * not include the Supabase origin, so the browser refused every auth
   * request and the screen said "Sign-in could not be completed. Please try
   * again." — which reads as a server hiccup and sent nobody looking at the
   * CSP. The browser reports a blocked request as an ordinary network failure,
   * so this cannot distinguish "blocked" from "offline"; it can at least say
   * the request did not arrive, which is the fact that matters.
   */
  if (
    lower.includes('failed to fetch') ||
    lower.includes('networkerror') ||
    lower.includes('network request failed') ||
    lower.includes('load failed')
  ) {
    return 'Could not reach the sign-in service. Check your connection — and if other people cannot sign in either, this is not your connection.';
  }
  return 'Sign-in could not be completed. Please try again.';
}
