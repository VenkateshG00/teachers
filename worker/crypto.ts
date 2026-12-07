/**
 * Sealing a teacher's own provider key, so that Postgres never sees it.
 *
 * WHY THIS FILE EXISTS. A teacher may paste a Groq key cut from their personal
 * account. That is a credential belonging to a person, held on their behalf, and
 * CLAUDE.md rule 5 says secrets stay in the Worker. The plaintext therefore
 * never enters the database: it is encrypted here with AES-GCM and only the
 * ciphertext, the IV and a four-character hint are stored. A leaked database --
 * or a leaked backup, which is the likelier one -- yields nothing usable,
 * because the secret that opens it exists only as a Worker secret.
 *
 * WHY NOT `pgcrypto`. Encrypting in SQL would have put the plaintext in a
 * statement, which means it travels through PostgREST and the query path and
 * can land in a statement log on the way. It would also move the secret into
 * the database's reach, which is the one place this design is trying to keep it
 * out of. (And the test suite runs the migrations against PGlite, which has no
 * pgcrypto.)
 *
 * WHY AES-GCM. Authenticated encryption: a tampered ciphertext fails to
 * decrypt rather than yielding a silently wrong key that would then be sent to
 * a provider as a bearer token. WebCrypto ships it in the Workers runtime, so
 * there is no dependency to add (AGENTS.md rule 8).
 *
 * WHY SHA-256 AND NOT A PASSWORD KDF. `AI_KEY_SECRET` is a generated,
 * high-entropy Worker secret, not a human-chosen password, so there is nothing
 * for PBKDF2's iteration count to buy -- it exists to make guessing a weak
 * secret expensive. SHA-256 is used only to turn a secret of arbitrary length
 * into the exact 256 bits AES-GCM wants. Choosing PBKDF2 here would cost CPU
 * on every AI request for no increase in difficulty.
 *
 * WHY THE ROW'S IDENTITY IS BOUND IN. AES-GCM takes "additional authenticated
 * data": bytes that are not encrypted but that the authentication tag covers,
 * so a ciphertext only opens when the SAME aad is supplied again. The row's
 * `workspace_id:owner_id` is passed as that aad, which closes a hole RLS cannot
 * see. `authenticated` holds UPDATE on `teacher_ai_keys` and the owner may
 * rewrite their own row, so a teacher who obtained a colleague's ciphertext and
 * iv -- from a backup, a log, or their own read of the table -- could paste
 * those two values into their own row and have the Worker happily decrypt and
 * SPEND the colleague's provider key. Nothing in the policies forbids it: the
 * row is theirs and so is the write. Binding the identity makes the stolen
 * bytes fail to open once they sit under a different owner.
 *
 * ROTATION. There is none. Changing `AI_KEY_SECRET` makes every stored key
 * undecryptable and each teacher has to paste theirs again. For a school with
 * a handful of teachers that is a deliberate omission rather than an oversight;
 * the alternative is a key-version column and a re-encryption path that nobody
 * would exercise.
 */

import type { ChatAiProvider } from '../shared/constants.js';
import { ApiError } from '../shared/errors.js';
import type { Env } from './env.js';

/** AES-GCM's standard nonce length. 12 bytes, fresh for every encryption. */
const IV_BYTES = 12;

/**
 * A secret shorter than this is treated as absent.
 *
 * Without the floor, a placeholder such as `changeme` would encrypt and decrypt
 * perfectly and the feature would look configured while offering no protection
 * at all. Failing loudly at the moment of use is the same choice
 * `enforceRateLimit` makes about a missing service-role key: a deployment that
 * got a secret wrong should be noisy, not quietly weaker than it claims.
 */
const MIN_SECRET_CHARS = 16;

/**
 * The Worker secret, or a clear refusal.
 *
 * `feature_not_configured` is the code the rest of the application already uses
 * for "an optional service has not been set up", so an unconfigured deployment
 * answers 503 with a message a teacher can act on instead of a 500. The detail
 * names the variable and never its value; it goes to the Worker log, which
 * worker/log.ts redacts.
 */
export function requireAiKeySecret(env: Env): string {
  const secret = env.AI_KEY_SECRET?.trim();
  if (!secret) {
    throw new ApiError('feature_not_configured', { detail: 'AI_KEY_SECRET is not set' });
  }
  if (secret.length < MIN_SECRET_CHARS) {
    throw new ApiError('feature_not_configured', {
      detail: `AI_KEY_SECRET is shorter than ${MIN_SECRET_CHARS} characters`,
    });
  }
  return secret;
}

/** True when a teacher key could be sealed or opened right now. */
export function canSealSecrets(env: Env): boolean {
  const secret = env.AI_KEY_SECRET?.trim();
  return typeof secret === 'string' && secret.length >= MIN_SECRET_CHARS;
}

/**
 * The aad for a teacher's stored key: the row it belongs in.
 *
 * Both ids come from the verified session at every call site, never from a
 * request body (CLAUDE.md rule 2), so this cannot be aimed at another row.
 */
export type StoredAiKeyProvider = ChatAiProvider | 'nvidia_production';

export function aiKeyAad(
  workspaceId: string,
  ownerId: string,
  provider: StoredAiKeyProvider = 'groq',
  connectionScope?: string,
): Uint8Array {
  // Keep legacy Groq keys readable and bind NVIDIA keys to their own slot.
  const row = `teacher_ai_key:${workspaceId}:${ownerId}`;
  const scope = connectionScope === undefined ? provider : `${provider}:${connectionScope}`;
  return new TextEncoder().encode(provider === 'groq' ? row : `${row}:${scope}`);
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function importKey(secret: string): Promise<CryptoKey> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret));
  return crypto.subtle.importKey('raw', digest, { name: 'AES-GCM' }, false, [
    'encrypt',
    'decrypt',
  ]);
}

export interface SealedSecret {
  /** Base64 AES-GCM ciphertext, including the authentication tag. */
  readonly ciphertext: string;
  /** Base64 of the IV this ciphertext was produced with. */
  readonly iv: string;
}

/**
 * Seals a plaintext secret under `secret`.
 *
 * The IV is random and NEW every time this is called, including when a teacher
 * re-pastes the same key. Reusing an IV under one AES-GCM key is the failure
 * that breaks the construction outright, so it is generated here and never
 * derived from anything about the row.
 */
export async function encryptSecret(
  plaintext: string,
  secret: string,
  aad: Uint8Array,
): Promise<SealedSecret> {
  if (!plaintext) throw new ApiError('invalid_request', { detail: 'nothing to encrypt' });

  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const key = await importKey(secret);
  const sealed = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: aad },
    key,
    new TextEncoder().encode(plaintext),
  );

  return { ciphertext: toBase64(new Uint8Array(sealed)), iv: toBase64(iv) };
}

/**
 * Opens a sealed secret, or throws.
 *
 * Every failure -- malformed base64, a wrong secret, a tampered ciphertext --
 * arrives here as the same `internal_error`, with the reason in the
 * server-side detail only. The distinction is not useful to a caller and the
 * one thing that must not happen is a partial or unauthenticated plaintext
 * being handed back and then used as a bearer token.
 */
export async function decryptSecret(
  ciphertext: string,
  iv: string,
  secret: string,
  aad: Uint8Array,
): Promise<string> {
  let sealedBytes: Uint8Array;
  let ivBytes: Uint8Array;
  try {
    sealedBytes = fromBase64(ciphertext);
    ivBytes = fromBase64(iv);
  } catch {
    throw new ApiError('internal_error', { detail: 'stored key is not valid base64' });
  }

  if (ivBytes.byteLength !== IV_BYTES) {
    throw new ApiError('internal_error', { detail: 'stored key iv has the wrong length' });
  }

  const key = await importKey(secret);
  let opened: ArrayBuffer;
  try {
    opened = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: ivBytes, additionalData: aad },
      key,
      sealedBytes,
    );
  } catch {
    // Either AI_KEY_SECRET changed since the row was written -- the likely one,
    // and the teacher has to paste their key again -- or the ciphertext was
    // sealed for a DIFFERENT row and has been moved into this one, which is the
    // attack the aad exists to stop. Both arrive here identically on purpose.
    throw new ApiError('internal_error', { detail: 'stored key could not be decrypted' });
  }

  return new TextDecoder().decode(opened);
}

/**
 * The last four characters of a key, which is the only part of it that is ever
 * shown, logged or returned.
 */
export function secretHint(plaintext: string): string {
  return plaintext.slice(-4);
}
