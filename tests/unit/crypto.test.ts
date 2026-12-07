/**
 * Sealing a teacher's own provider key.
 *
 * This is the only thing standing between a leaked database — or, far likelier,
 * a leaked backup — and the staff's own API credentials. It had no test and had
 * never been executed: it typechecked, and that was all anyone could say.
 *
 * The properties below are the ones that matter if the file is ever rewritten.
 */

import { describe, expect, it } from 'vitest';
import {
  aiKeyAad,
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

const WORKSPACE = '11b0c7db-0000-4000-8000-000000000001';
const ALICE = '595f50f5-0000-4000-8000-00000000000a';
const BOB = '595f50f5-0000-4000-8000-00000000000b';

const AAD = aiKeyAad(WORKSPACE, ALICE);

describe('sealing and opening a secret', () => {
  it('isolates production NVIDIA keys from trials and endpoint changes', async () => {
    const production = aiKeyAad(WORKSPACE, ALICE, 'nvidia_production', 'approved-connection');
    const sealed = await encryptSecret(KEY, SECRET, production);
    await expect(decryptSecret(sealed.ciphertext, sealed.iv, SECRET, aiKeyAad(WORKSPACE, ALICE, 'nvidia')))
      .rejects.toThrow();
    await expect(decryptSecret(
      sealed.ciphertext, sealed.iv, SECRET, aiKeyAad(WORKSPACE, ALICE, 'nvidia_production', 'different-connection'),
    )).rejects.toThrow();
    await expect(decryptSecret(sealed.ciphertext, sealed.iv, SECRET, production)).resolves.toBe(KEY);
  });

  it('keeps Groq and NVIDIA ciphertext bound to separate provider slots', async () => {
    const nvidiaAad = aiKeyAad(WORKSPACE, ALICE, 'nvidia');
    const nvidia = await encryptSecret(KEY, SECRET, nvidiaAad);
    await expect(decryptSecret(nvidia.ciphertext, nvidia.iv, SECRET, AAD)).rejects.toThrow();
    expect(await decryptSecret(nvidia.ciphertext, nvidia.iv, SECRET, nvidiaAad)).toBe(KEY);
    expect(aiKeyAad(WORKSPACE, ALICE, 'groq')).toEqual(AAD);
  });

  it('round-trips the exact plaintext', async () => {
    const sealed = await encryptSecret(KEY, SECRET, AAD);
    expect(await decryptSecret(sealed.ciphertext, sealed.iv, SECRET, AAD)).toBe(KEY);
  });

  it('never stores the plaintext in the ciphertext', async () => {
    // The whole point. If this fails, the database holds the key in the clear.
    const sealed = await encryptSecret(KEY, SECRET, AAD);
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
    const a = await encryptSecret(KEY, SECRET, AAD);
    const b = await encryptSecret(KEY, SECRET, AAD);
    expect(a.iv).not.toBe(b.iv);
    expect(a.ciphertext).not.toBe(b.ciphertext);
    expect(await decryptSecret(b.ciphertext, b.iv, SECRET, AAD)).toBe(KEY);
  });

  it('refuses to open with the wrong secret', async () => {
    // Rotating AI_KEY_SECRET must make old rows unreadable, not silently wrong.
    const sealed = await encryptSecret(KEY, SECRET, AAD);
    await expect(decryptSecret(sealed.ciphertext, sealed.iv, `${SECRET}x`, AAD)).rejects.toThrow();
  });

  it('refuses TAMPERED ciphertext rather than returning a corrupted string', async () => {
    /*
     * Why AES-GCM and not CBC. An unauthenticated mode would hand back a
     * mangled string, which the Worker would then send to Groq as a bearer
     * token. Authenticated encryption fails instead.
     */
    const sealed = await encryptSecret(KEY, SECRET, AAD);
    const flipped = sealed.ciphertext.slice(0, -4) + (sealed.ciphertext.endsWith('A') ? 'B' : 'A');
    await expect(decryptSecret(flipped, sealed.iv, SECRET, AAD)).rejects.toThrow();
  });

  it('refuses a ciphertext opened with another row IV', async () => {
    const a = await encryptSecret(KEY, SECRET, AAD);
    const b = await encryptSecret(KEY, SECRET, AAD);
    await expect(decryptSecret(a.ciphertext, b.iv, SECRET, AAD)).rejects.toThrow();
  });

  it('refuses a ciphertext TRANSPLANTED into another teacher\'s row', async () => {
    /*
     * The hole the aad closes, and the one RLS cannot see.
     *
     * `authenticated` holds UPDATE on teacher_ai_keys and a teacher may rewrite
     * their OWN row — that is a legitimate re-paste. So a teacher who obtained
     * Alice's ciphertext and iv (her row is readable to her through PostgREST,
     * and it is in every backup) could write those two values into their own
     * row and have the Worker open and SPEND Alice's Groq key. Every policy
     * would be satisfied: the row is theirs and so is the write.
     *
     * Sealed under Alice's row identity, those bytes do not open under Bob's.
     */
    const alice = await encryptSecret(KEY, SECRET, aiKeyAad(WORKSPACE, ALICE));
    await expect(
      decryptSecret(alice.ciphertext, alice.iv, SECRET, aiKeyAad(WORKSPACE, BOB)),
    ).rejects.toThrow();
    // ...and still opens for Alice, so the binding is not simply breaking it.
    expect(await decryptSecret(alice.ciphertext, alice.iv, SECRET, aiKeyAad(WORKSPACE, ALICE))).toBe(
      KEY,
    );
  });

  it('refuses a ciphertext moved to another WORKSPACE, same owner id', async () => {
    // The workspace half of the binding, so a future second school cannot be
    // the seam.
    const other = '11b0c7db-0000-4000-8000-000000000002';
    const sealed = await encryptSecret(KEY, SECRET, aiKeyAad(WORKSPACE, ALICE));
    await expect(
      decryptSecret(sealed.ciphertext, sealed.iv, SECRET, aiKeyAad(other, ALICE)),
    ).rejects.toThrow();
  });

  it('handles a key with the full range of characters a provider might issue', async () => {
    const odd = 'gsk_-_09azAZ' + 'x'.repeat(100);
    const sealed = await encryptSecret(odd, SECRET, AAD);
    expect(await decryptSecret(sealed.ciphertext, sealed.iv, SECRET, AAD)).toBe(odd);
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
