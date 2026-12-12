/**
 * `signInWithMagicLink` must say the same thing, by the same path, for an
 * address with an account and one without (security check 24). Before this
 * was fixed, the unknown-address case alone went through the `error` branch —
 * identical wording, but rendered as a danger callout with `role="alert"`
 * instead of the success callout an address with an account produced, which
 * told a screen reader, and anyone glancing at the colour, which case they
 * were in. This test is on the client function the screen calls, not the
 * screen itself: see `tests/e2e/sign-in.spec.ts` for the rendered callout.
 *
 * supabase-js's own network calls are never reached: `createClient` is
 * replaced, so this is a unit test of `signInWithMagicLink`'s branch on the
 * error supabase-js hands back, not of GoTrue.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const signInWithOtp = vi.fn();

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({ auth: { signInWithOtp } }),
  isAuthRetryableFetchError: () => false,
}));

beforeEach(() => {
  signInWithOtp.mockReset();
  vi.resetModules();
  vi.stubGlobal('window', { location: new URL('https://app.example/') });
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      new Response(
        JSON.stringify({
          appName: 'LessonWell',
          timezone: 'UTC',
          supabaseUrl: 'https://proj.supabase.co',
          supabaseAnonKey: 'anon-key',
          capabilities: { database: true, ai: false, push: false },
          vapidPublicKey: null,
        }),
        { status: 200 },
      ),
    ),
  );
});

async function callWith(message: string | null): Promise<unknown> {
  signInWithOtp.mockResolvedValue({ error: message ? { message } : null });
  const { signInWithMagicLink } = await import('../../src/lib/auth.js');
  let thrown: unknown;
  try {
    await signInWithMagicLink('someone@school.example');
  } catch (error) {
    thrown = error;
  }
  return thrown;
}

describe('signInWithMagicLink, an address with no account', () => {
  it.each(['Signups not allowed for otp', 'User not found'])(
    'resolves instead of throwing on "%s", the same as a known address',
    async (message) => {
      expect(await callWith(message)).toBeUndefined();
    },
  );

  it('still throws for a failure that says nothing about the address', async () => {
    const thrown = await callWith('Email rate limit exceeded');
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toMatch(/too many/i);
  });

  it('resolves when the address does have an account', async () => {
    expect(await callWith(null)).toBeUndefined();
  });
});
