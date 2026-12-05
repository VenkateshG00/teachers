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

import { createClient } from '@supabase/supabase-js';
import type { Session, SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';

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

/**
 * Loads the public configuration from the Worker rather than from build-time
 * environment variables. That way the deployed Worker is the single source of
 * truth for which project it talks to, and a rebuilt client cannot drift from it.
 */
export async function loadPublicConfig(): Promise<PublicConfig> {
  if (publicConfig) return publicConfig;
  const response = await fetch('/api/config', { credentials: 'omit' });
  if (!response.ok) throw new Error('Could not load application configuration.');
  const parsed = PublicConfigSchema.safeParse(await response.json());
  if (!parsed.success) {
    throw new Error('The server returned an unexpected configuration response.');
  }
  publicConfig = parsed.data;
  return publicConfig;
}

export function getPublicConfig(): PublicConfig | null {
  return publicConfig;
}

export async function getSupabase(): Promise<SupabaseClient> {
  if (client) return client;
  const config = await loadPublicConfig();
  if (!config.supabaseUrl || !config.supabaseAnonKey) {
    throw new Error('This deployment has not been connected to a database yet.');
  }
  client = createClient(config.supabaseUrl, config.supabaseAnonKey, {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: true,
      flowType: 'pkce',
    },
  });
  return client;
}

export async function getSession(): Promise<Session | null> {
  const supabase = await getSupabase();
  const { data } = await supabase.auth.getSession();
  return data.session;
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
  if (error) throw new Error(friendlyAuthMessage(error.message));
}

export async function setPassword(password: string): Promise<void> {
  const supabase = await getSupabase();
  const { error } = await supabase.auth.updateUser({ password });
  if (error) throw new Error(friendlyAuthMessage(error.message));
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
 * `emailRedirectTo` matches the magic-link redirect: it opens the app at `/`,
 * where Supabase's recovery token is picked up and the teacher is prompted to
 * choose a new password through the same `setPassword` call above.
 */
export async function sendPasswordResetEmail(): Promise<void> {
  const supabase = await getSupabase();
  const {
    data: { session },
  } = await supabase.auth.getSession();
  const email = session?.user.email;
  if (!email) throw new Error('You need to be signed in to request a reset link.');

  const { error } = await supabase.auth.resetPasswordForEmail(email, {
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

export async function signOut(): Promise<void> {
  const supabase = await getSupabase();
  await supabase.auth.signOut();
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
function friendlyAuthMessage(raw: string): string {
  const lower = raw.toLowerCase();
  if (lower.includes('invalid login credentials')) {
    return 'That email address and password did not match. Please try again.';
  }
  if (lower.includes('signups not allowed') || lower.includes('user not found')) {
    return 'If that address has an account, a sign-in link is on its way.';
  }
  if (lower.includes('email rate limit') || lower.includes('too many')) {
    return 'Too many attempts. Please wait a few minutes and try again.';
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
