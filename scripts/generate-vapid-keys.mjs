#!/usr/bin/env node
/**
 * Generates a VAPID key pair for Web Push.
 *
 * Prints the values once. The PRIVATE key must go straight into
 * `wrangler secret put VAPID_PRIVATE_KEY` and must never be committed or pasted
 * anywhere else. The public key is safe to expose; the browser needs it.
 */
import { webcrypto } from 'node:crypto';

const pair = await webcrypto.subtle.generateKey(
  { name: 'ECDSA', namedCurve: 'P-256' },
  true,
  ['sign', 'verify'],
);

const toBase64Url = (buffer) =>
  Buffer.from(buffer).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const publicRaw = await webcrypto.subtle.exportKey('raw', pair.publicKey);
const privateJwk = await webcrypto.subtle.exportKey('jwk', pair.privateKey);

console.log('\nVAPID key pair generated.\n');
console.log('VAPID_PUBLIC_KEY');
console.log(toBase64Url(publicRaw));
console.log('\nVAPID_PRIVATE_KEY  (secret — set it and do not keep a copy in a file)');
console.log(privateJwk.d);
console.log('\nVAPID_SUBJECT      (a mailto: or https: contact for your school)');
console.log('mailto:admin@your-school.example');
console.log('\nSet all three:');
console.log('  npx wrangler secret put VAPID_PUBLIC_KEY');
console.log('  npx wrangler secret put VAPID_PRIVATE_KEY');
console.log('  npx wrangler secret put VAPID_SUBJECT');
console.log('\nReminders stay switched off until all three are present.\n');
