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

export async function signOut(): Promise<void> {
  const supabase = await getSupabase();
  await supabase.auth.signOut();
}

export async function onAuthChange(callback: (session: Session | null) => void): Promise<() => void> {
  const supabase = await getSupabase();
  const { data } = supabase.auth.onAuthStateChange((_event, session) => callback(session));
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
  return 'Sign-in could not be completed. Please try again.';
}
