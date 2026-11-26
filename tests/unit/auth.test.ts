/**
 * Token verification.
 *
 * `worker/auth.ts` is the front door. Everything behind it — including every
 * row-level security policy — trusts the user id this module extracts, so a
 * flaw here would make the rest of the access model irrelevant.
 *
 * These tests mint real ES256 and HS256 tokens with WebCrypto and serve a real
 * JWKS through a stubbed `fetch`, so the verification path is exercised rather
 * than mocked. The cases are the ways JWT verification is actually broken in
 * practice: algorithm confusion, `alg: none`, an unsigned or tampered payload,
 * an expired token, and a token minted for a different issuer or audience.
 */

import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { authenticate } from '../../worker/auth.js';
import type { Env } from '../../worker/env.js';
import { ApiError } from '../../shared/errors.js';

const SUPABASE_URL = 'https://project-ref.supabase.co';
const USER_ID = '11111111-1111-1111-1111-111111111111';

const env = {
  SUPABASE_URL,
  SUPABASE_ANON_KEY: 'test-anon-key',
} as unknown as Env;

/**
 * The JWKS cache in worker/auth.ts is keyed by project URL and lives as long as
 * the module does — correct for a Worker isolate, but it would bleed between
 * tests here. Any test whose outcome depends on what the JWKS endpoint returns
 * uses a distinct project URL so that it starts with a cold cache.
 */
let uniqueProject = 0;
function freshEnv(): { env: Env; issuer: string } {
  uniqueProject += 1;
  const url = `https://project-${uniqueProject}.supabase.co`;
  return {
    env: { SUPABASE_URL: url, SUPABASE_ANON_KEY: 'test-anon-key' } as unknown as Env,
    issuer: `${url}/auth/v1`,
  };
}

let signingKey: CryptoKey;
let jwks: { keys: JsonWebKey[] };

function base64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function encodeSegment(value: unknown): string {
  return base64Url(new TextEncoder().encode(JSON.stringify(value)));
}

const now = (): number => Math.floor(Date.now() / 1000);

/** A claim set that passes every check, so each test can spoil exactly one thing. */
function validClaims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sub: USER_ID,
    iss: `${SUPABASE_URL}/auth/v1`,
    aud: 'authenticated',
    email: 'teacher@example.test',
    iat: now() - 10,
    exp: now() + 3600,
    ...overrides,
  };
}

async function signEs256(
  claims: Record<string, unknown>,
  header: Record<string, unknown> = {},
): Promise<string> {
  const headerSegment = encodeSegment({ alg: 'ES256', typ: 'JWT', kid: 'test-key', ...header });
  const payloadSegment = encodeSegment(claims);
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      signingKey,
      new TextEncoder().encode(`${headerSegment}.${payloadSegment}`),
    ),
  );
  return `${headerSegment}.${payloadSegment}.${base64Url(signature)}`;
}

async function signHs256(claims: Record<string, unknown>, secret: string): Promise<string> {
  const headerSegment = encodeSegment({ alg: 'HS256', typ: 'JWT' });
  const payloadSegment = encodeSegment(claims);
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      'HMAC',
      key,
      new TextEncoder().encode(`${headerSegment}.${payloadSegment}`),
    ),
  );
  return `${headerSegment}.${payloadSegment}.${base64Url(signature)}`;
}

function request(token?: string): Request {
  return new Request('https://app.example.test/api/me', {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
}

/** Serves the real JWKS, as the Supabase project endpoint would. */
function stubJwks(body: unknown = jwks, ok = true): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.includes('/.well-known/jwks.json')) {
        return new Response(JSON.stringify(body), {
          status: ok ? 200 : 500,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`unexpected fetch to ${url}`);
    }),
  );
}

beforeAll(async () => {
  const pair = (await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair;

  signingKey = pair.privateKey;

  const publicJwk = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as JsonWebKey;
  jwks = { keys: [{ ...publicJwk, kid: 'test-key', alg: 'ES256', use: 'sig' } as JsonWebKey] };
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Asserts the call was refused, and with which code. */
async function expectRejected(token: string | undefined, code: string): Promise<void> {
  stubJwks();
  await expect(authenticate(request(token), env)).rejects.toSatisfy(
    (error: unknown) => error instanceof ApiError && error.code === code,
  );
}

describe('a valid token', () => {
  it('is accepted and yields the subject and email', async () => {
    stubJwks();
    const user = await authenticate(request(await signEs256(validClaims())), env);
    expect(user.userId).toBe(USER_ID);
    expect(user.email).toBe('teacher@example.test');
    expect(user.token).toBeTypeOf('string');
  });

  it('is accepted when the audience is an array containing "authenticated"', async () => {
    stubJwks();
    const token = await signEs256(validClaims({ aud: ['authenticated', 'other'] }));
    const user = await authenticate(request(token), env);
    expect(user.userId).toBe(USER_ID);
  });

  it('caches the JWKS rather than refetching for every request', async () => {
    const { env: coldEnv, issuer } = freshEnv();
    stubJwks();
    const token = await signEs256(validClaims({ iss: issuer }));
    await authenticate(request(token), coldEnv);
    await authenticate(request(token), coldEnv);
    // One network call for two verifications.
    expect((globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1);
  });
});

describe('algorithm attacks', () => {
  it('rejects alg: none, even with a well-formed payload', async () => {
    // The classic attack: strip the signature and claim no algorithm was used.
    const token = `${encodeSegment({ alg: 'none', typ: 'JWT' })}.${encodeSegment(validClaims())}.`;
    await expectRejected(token, 'unauthenticated');
  });

  it('rejects an algorithm outside the allowlist', async () => {
    const token = `${encodeSegment({ alg: 'RS512', typ: 'JWT' })}.${encodeSegment(validClaims())}.AAAA`;
    await expectRejected(token, 'unauthenticated');
  });

  it('rejects a missing alg header', async () => {
    const token = `${encodeSegment({ typ: 'JWT' })}.${encodeSegment(validClaims())}.AAAA`;
    await expectRejected(token, 'unauthenticated');
  });

  it('refuses an HS256 token when no JWT secret is configured', async () => {
    // Algorithm confusion: present an HS256 token while the project publishes
    // an EC verification key. HS256 is opt-in and this env has no
    // SUPABASE_JWT_SECRET, so the token is refused outright.
    const token = await signHs256(validClaims(), 'not-the-right-secret');
    await expectRejected(token, 'unauthenticated');
  });

  it('verifies an HS256 token against the JWT secret when one IS configured', async () => {
    const legacyEnv = {
      SUPABASE_URL,
      SUPABASE_ANON_KEY: 'test-anon-key',
      SUPABASE_JWT_SECRET: 'the-real-project-jwt-secret',
    } as unknown as Env;

    stubJwks();
    const good = await signHs256(validClaims(), 'the-real-project-jwt-secret');
    const user = await authenticate(request(good), legacyEnv);
    expect(user.userId).toBe(USER_ID);

    // And a token signed with the anon key — what the previous implementation
    // compared against — is correctly rejected.
    const wrong = await signHs256(validClaims(), 'test-anon-key');
    await expect(authenticate(request(wrong), legacyEnv)).rejects.toThrow(ApiError);
  });
});

describe('signature integrity', () => {
  it('rejects a tampered payload', async () => {
    stubJwks();
    const token = await signEs256(validClaims());
    const [header, , signature] = token.split('.') as [string, string, string];

    // Re-encode the payload with a different subject, keeping the signature.
    const forged = `${header}.${encodeSegment(
      validClaims({ sub: '99999999-9999-9999-9999-999999999999' }),
    )}.${signature}`;

    await expect(authenticate(request(forged), env)).rejects.toThrow(ApiError);
  });

  it('rejects a signature from a different key', async () => {
    const otherPair = (await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify'],
    )) as CryptoKeyPair;

    const headerSegment = encodeSegment({ alg: 'ES256', typ: 'JWT', kid: 'test-key' });
    const payloadSegment = encodeSegment(validClaims());
    const signature = new Uint8Array(
      await crypto.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' },
        otherPair.privateKey,
        new TextEncoder().encode(`${headerSegment}.${payloadSegment}`),
      ),
    );

    await expectRejected(
      `${headerSegment}.${payloadSegment}.${base64Url(signature)}`,
      'unauthenticated',
    );
  });
});

describe('claim validation', () => {
  it('rejects an expired token with a distinct code', async () => {
    // A distinct code so the client can prompt a re-sign-in rather than an error.
    stubJwks();
    const token = await signEs256(validClaims({ exp: now() - 60, iat: now() - 3600 }));
    await expect(authenticate(request(token), env)).rejects.toSatisfy(
      (error: unknown) => error instanceof ApiError && error.code === 'session_expired',
    );
  });

  it('rejects a token issued far in the future', async () => {
    stubJwks();
    const token = await signEs256(validClaims({ iat: now() + 7200 }));
    await expectRejected(token, 'unauthenticated');
  });

  it('rejects a token from a different issuer', async () => {
    stubJwks();
    const token = await signEs256(validClaims({ iss: 'https://attacker.example/auth/v1' }));
    await expectRejected(token, 'unauthenticated');
  });

  it('rejects a token for a different audience', async () => {
    // A service token must not be usable on a teacher-scoped route.
    stubJwks();
    const token = await signEs256(validClaims({ aud: 'service_role' }));
    await expectRejected(token, 'unauthenticated');
  });

  it('rejects a subject that is not a uuid', async () => {
    stubJwks();
    const token = await signEs256(validClaims({ sub: 'admin' }));
    await expectRejected(token, 'unauthenticated');
  });

  it('rejects a missing subject', async () => {
    stubJwks();
    const token = await signEs256(validClaims({ sub: undefined }));
    await expectRejected(token, 'unauthenticated');
  });
});

describe('malformed input', () => {
  it('rejects a request with no Authorization header', async () => {
    await expectRejected(undefined, 'unauthenticated');
  });

  it('rejects a token that is not three segments', async () => {
    await expectRejected('not.a.valid.jwt.at.all', 'unauthenticated');
    await expectRejected('onlyonesegment', 'unauthenticated');
  });

  it('rejects a segment that is not valid JSON', async () => {
    await expectRejected(`${base64Url(new TextEncoder().encode('{nope'))}.e30.AAAA`, 'unauthenticated');
  });

  it('rejects an absurdly long token before doing any crypto', async () => {
    // Guards against a token being used as a CPU amplifier.
    await expectRejected('a'.repeat(9000), 'unauthenticated');
  });
});

describe('when the JWKS endpoint is unavailable', () => {
  it('fails closed rather than admitting the request', async () => {
    const { env: coldEnv, issuer } = freshEnv();
    stubJwks({}, false);
    const token = await signEs256(validClaims({ iss: issuer }));
    await expect(authenticate(request(token), coldEnv)).rejects.toThrow(ApiError);
  });

  it('rejects when the project publishes no matching key', async () => {
    const { env: coldEnv, issuer } = freshEnv();
    stubJwks({ keys: [] });
    const token = await signEs256(validClaims({ iss: issuer }));
    await expect(authenticate(request(token), coldEnv)).rejects.toSatisfy(
      (error: unknown) => error instanceof ApiError && error.code === 'unauthenticated',
    );
  });
});
