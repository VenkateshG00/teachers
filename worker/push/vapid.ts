/**
 * Web Push with VAPID, implemented on WebCrypto.
 *
 * The usual `web-push` library is Node-only, so this implements the two pieces a
 * Worker actually needs: a signed VAPID JWT for the Authorization header, and
 * aes128gcm payload encryption (RFC 8291).
 *
 * The private key never leaves the Worker; only `VAPID_PUBLIC_KEY` is served to the
 * browser, which is what the spec intends.
 */

const encoder = new TextEncoder();

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlDecode(value: string): Uint8Array {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(padded + '='.repeat((4 - (padded.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** An uncompressed P-256 point (0x04 || X || Y) as a JWK. */
function pointToJwk(point: Uint8Array): JsonWebKey {
  if (point.length !== 65 || point[0] !== 0x04) {
    throw new Error('expected an uncompressed P-256 point');
  }
  return {
    kty: 'EC',
    crv: 'P-256',
    x: base64UrlEncode(point.slice(1, 33)),
    y: base64UrlEncode(point.slice(33, 65)),
    ext: true,
  };
}

async function importVapidPrivateKey(
  privateKeyB64: string,
  publicKeyB64: string,
): Promise<CryptoKey> {
  const publicPoint = base64UrlDecode(publicKeyB64);
  const jwk = pointToJwk(publicPoint);
  jwk.d = base64UrlEncode(base64UrlDecode(privateKeyB64));
  jwk.key_ops = ['sign'];
  return crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, [
    'sign',
  ]);
}

/** The ES256 JWT a push service requires in the Authorization header. */
async function createVapidJwt(
  audience: string,
  subject: string,
  privateKey: CryptoKey,
): Promise<string> {
  const header = base64UrlEncode(encoder.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const payload = base64UrlEncode(
    encoder.encode(
      JSON.stringify({
        aud: audience,
        // Twelve hours: comfortably inside the 24-hour maximum the spec allows.
        exp: Math.floor(Date.now() / 1000) + 12 * 60 * 60,
        sub: subject,
      }),
    ),
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      privateKey,
      encoder.encode(`${header}.${payload}`),
    ),
  );
  return `${header}.${payload}.${base64UrlEncode(signature)}`;
}

async function hkdf(
  salt: Uint8Array,
  ikm: Uint8Array,
  info: Uint8Array,
  length: number,
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: salt as BufferSource, info: info as BufferSource },
    key,
    length * 8,
  );
  return new Uint8Array(bits);
}

export interface PushSubscriptionKeys {
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
}

export interface PushResult {
  readonly ok: boolean;
  readonly status: number;
  /** True when the subscription is permanently gone and should be removed. */
  readonly expired: boolean;
}

/**
 * Encrypts and delivers one notification.
 *
 * Payload encryption follows RFC 8291: an ephemeral P-256 key agreement with the
 * subscription's public key, HKDF to derive the content encryption key and nonce,
 * then a single AES-128-GCM record.
 */
export async function sendPushNotification(
  subscription: PushSubscriptionKeys,
  payload: string,
  vapid: { publicKey: string; privateKey: string; subject: string },
  timeoutMs = 10_000,
): Promise<PushResult> {
  const endpointUrl = new URL(subscription.endpoint);
  // Only a real push service over TLS is contacted (security check 23).
  if (endpointUrl.protocol !== 'https:') {
    return { ok: false, status: 0, expired: false };
  }

  const clientPublic = base64UrlDecode(subscription.p256dh);
  const authSecret = base64UrlDecode(subscription.auth);

  // An ephemeral key pair per message, as the spec requires.
  // generateKey's return type is the CryptoKey | CryptoKeyPair union; an ECDH
  // curve always yields a pair, and exportKey('raw') always yields an
  // ArrayBuffer. Both narrowings are safe and the compiler cannot infer either.
  const ephemeral = (await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits'],
  )) as CryptoKeyPair;
  const ephemeralPublic = new Uint8Array(
    (await crypto.subtle.exportKey('raw', ephemeral.publicKey)) as ArrayBuffer,
  );

  const clientKey = await crypto.subtle.importKey(
    'jwk',
    pointToJwk(clientPublic),
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  );
  // Cloudflare's type definitions name the peer key `$public`; the runtime accepts
  // the standard `public` spelling, so both are supplied and the cast keeps tsc happy.
  const sharedSecret = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'ECDH', public: clientKey } as unknown as SubtleCryptoDeriveKeyAlgorithm,
      ephemeral.privateKey,
      256,
    ),
  );

  // PRK: the key agreement mixed with the subscription's auth secret.
  const authInfo = concat(
    encoder.encode('WebPush: info\0'),
    clientPublic,
    ephemeralPublic,
  );
  const ikm = await hkdf(authSecret, sharedSecret, authInfo, 32);

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const contentEncryptionKey = await hkdf(
    salt,
    ikm,
    encoder.encode('Content-Encoding: aes128gcm\0'),
    16,
  );
  const nonce = await hkdf(salt, ikm, encoder.encode('Content-Encoding: nonce\0'), 12);

  // A single record: payload || 0x02 delimiter, padded to nothing extra.
  const plaintext = concat(encoder.encode(payload), new Uint8Array([0x02]));
  const aesKey = await crypto.subtle.importKey('raw', contentEncryptionKey, 'AES-GCM', false, [
    'encrypt',
  ]);
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aesKey, plaintext),
  );

  // aes128gcm header: salt(16) || record size(4) || key id length(1) || key id.
  const recordSize = new Uint8Array(4);
  new DataView(recordSize.buffer).setUint32(0, 4096, false);
  const body = concat(
    salt,
    recordSize,
    new Uint8Array([ephemeralPublic.length]),
    ephemeralPublic,
    ciphertext,
  );

  const privateKey = await importVapidPrivateKey(vapid.privateKey, vapid.publicKey);
  const jwt = await createVapidJwt(endpointUrl.origin, vapid.subject, privateKey);

  let response: Response;
  try {
    response = await fetch(subscription.endpoint, {
      method: 'POST',
      headers: {
        authorization: `vapid t=${jwt}, k=${vapid.publicKey}`,
        'content-encoding': 'aes128gcm',
        'content-type': 'application/octet-stream',
        ttl: '86400',
        urgency: 'normal',
      },
      body: body as BodyInit,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return { ok: false, status: 0, expired: false };
  }

  // 404 and 410 mean the browser discarded the subscription; the row should go.
  const expired = response.status === 404 || response.status === 410;
  return { ok: response.ok, status: response.status, expired };
}
