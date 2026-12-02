#!/usr/bin/env node
/**
 * Generates a Web Bot Auth signing key for the hosted scanner (decision 0022): an Ed25519
 * private JWK for the WEB_BOT_AUTH_PRIVATE_KEY secret, with its public key and keyid.
 *
 *   node apps/web/scripts/web-bot-auth-key.mjs <file>
 *
 * The private key is written to <file> (created with mode 600, never overwritten) and is
 * never printed. Set it as a secret, then delete the file:
 *
 *   sf env set WEB_BOT_AUTH_PRIVATE_KEY --value-from-stdin < <file>
 */
import { writeFileSync } from 'node:fs';

const file = process.argv[2];
if (!file) {
  console.error('usage: node apps/web/scripts/web-bot-auth-key.mjs <file for the private key>');
  process.exit(2);
}

const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
const thumbprintInput = `{"crv":"Ed25519","kty":"OKP","x":"${jwk.x}"}`;
const digest = new Uint8Array(
  await crypto.subtle.digest('SHA-256', new TextEncoder().encode(thumbprintInput)),
);
const keyid = Buffer.from(digest).toString('base64url');

// 'wx' creates the file or fails if it exists, in one step: a key is never overwritten.
try {
  writeFileSync(file, JSON.stringify({ kty: 'OKP', crv: 'Ed25519', x: jwk.x, d: jwk.d }), {
    mode: 0o600,
    flag: 'wx',
  });
} catch (error) {
  console.error(
    error.code === 'EEXIST' ? `${file} exists; refusing to overwrite a key` : String(error),
  );
  process.exit(1);
}
console.log(`private key written to ${file} (mode 600)`);
console.log(`keyid (JWK thumbprint): ${keyid}`);
console.log(`public JWK: ${JSON.stringify({ kty: 'OKP', crv: 'Ed25519', x: jwk.x, kid: keyid })}`);
