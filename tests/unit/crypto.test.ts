/**
 * Sealing a teacher's own provider key.
 *
 * This is the only thing standing between a leaked database — or, far likelier,
 * a leaked backup — and forty teachers' API credentials. It had no test and had
 * never been executed: it typechecked, and that was all anyone could say.
 *
 * The properties below are the ones that matter if the file is ever rewritten.
 */

import { describe, expect, it } from 'vitest';
import {
  canSealSecrets,
  decryptSecret,
  encryptSecret,
  requireAiKeySecret,
  secretHint,
} from '../../worker/crypto.js';
import { ApiError } from '../../shared/errors.js';
import type { Env } from '../../worker/env.js';

const SECRET = 'a-generated-32-byte-ish-worker-secret-value';
const KEY = 'gsk_abcdefghijklmnopqrstuvwxyz0123456789ABCD';

const env = (over: Partial<Env>): Env => ({ ...over }) as Env;

describe('sealing and opening a secret', () => {
  it('round-trips the exact plaintext', async () => {
    const sealed = await encryptSecret(KEY, SECRET);
    expect(await decryptSecret(sealed.ciphertext, sealed.iv, SECRET)).toBe(KEY);
  });

  it('never stores the plaintext in the ciphertext', async () => {
    // The whole point. If this fails, the database holds the key in the clear.
    const sealed = await encryptSecret(KEY, SECRET);
    expect(sealed.ciphertext).not.toContain(KEY);
    expect(sealed.ciphertext).not.toContain('gsk_');
    expect(sealed.iv).not.toContain('gsk_');
  });

  it('uses a fresh IV every time, so the same key seals differently', async () => {
    /*
     * AES-GCM reusing an IV under one key is a catastrophic break, not a
     * stylistic preference. Two teachers pasting the same key, or one teacher
     * re-pasting theirs, must not produce identical ciphertext.
     */
    const a = await encryptSecret(KEY, SECRET);
    const b = await encryptSecret(KEY, SECRET);
    expect(a.iv).not.toBe(b.iv);
    expect(a.ciphertext).not.toBe(b.ciphertext);
    expect(await decryptSecret(b.ciphertext, b.iv, SECRET)).toBe(KEY);
  });

  it('refuses to open with the wrong secret', async () => {
    // Rotating AI_KEY_SECRET must make old rows unreadable, not silently wrong.
    const sealed = await encryptSecret(KEY, SECRET);
    await expect(decryptSecret(sealed.ciphertext, sealed.iv, `${SECRET}x`)).rejects.toThrow();
  });

  it('refuses TAMPERED ciphertext rather than returning a corrupted string', async () => {
    /*
     * Why AES-GCM and not CBC. An unauthenticated mode would hand back a
     * mangled string, which the Worker would then send to Groq as a bearer
     * token. Authenticated encryption fails instead.
     */
    const sealed = await encryptSecret(KEY, SECRET);
    const flipped = sealed.ciphertext.slice(0, -4) + (sealed.ciphertext.endsWith('A') ? 'B' : 'A');
    await expect(decryptSecret(flipped, sealed.iv, SECRET)).rejects.toThrow();
  });

  it('refuses a ciphertext opened with another row IV', async () => {
    const a = await encryptSecret(KEY, SECRET);
    const b = await encryptSecret(KEY, SECRET);
    await expect(decryptSecret(a.ciphertext, b.iv, SECRET)).rejects.toThrow();
  });

  it('handles a key with the full range of characters a provider might issue', async () => {
    const odd = 'gsk_-_09azAZ' + 'x'.repeat(100);
    const sealed = await encryptSecret(odd, SECRET);
    expect(await decryptSecret(sealed.ciphertext, sealed.iv, SECRET)).toBe(odd);
  });
});

describe('the Worker secret itself', () => {
  it('treats a missing secret as the feature being unconfigured', () => {
    expect(canSealSecrets(env({}))).toBe(false);
    try {
      requireAiKeySecret(env({}));
      throw new Error('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).code).toBe('feature_not_configured');
    }
  });

  it('treats a SHORT secret as missing', () => {
    /*
     * A placeholder like "changeme" seals and opens perfectly, so the feature
     * would look configured while offering no protection at all. Fail closed.
     */
    expect(canSealSecrets(env({ AI_KEY_SECRET: 'changeme' }))).toBe(false);
    expect(() => requireAiKeySecret(env({ AI_KEY_SECRET: 'changeme' }))).toThrow(ApiError);
  });

  it('accepts a real one', () => {
    expect(canSealSecrets(env({ AI_KEY_SECRET: SECRET }))).toBe(true);
    expect(requireAiKeySecret(env({ AI_KEY_SECRET: SECRET }))).toBe(SECRET);
  });
});

describe('the hint shown back to the teacher', () => {
  it('is the last four characters and nothing else', () => {
    expect(secretHint(KEY)).toBe(KEY.slice(-4));
    expect(secretHint(KEY)).toHaveLength(4);
  });

  it('never reveals the distinctive start of the key', () => {
    // The prefix identifies the provider and is the half worth guessing from.
    expect(secretHint(KEY)).not.toContain('gsk');
  });
});
