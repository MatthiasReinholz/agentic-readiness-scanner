import { describe, expect, it } from 'vitest';

import type { FetchLike } from './budgeted-fetcher.js';
import {
  createWebBotAuthSigner,
  jwkThumbprint,
  KEY_DIRECTORY_PATH,
  withWebBotAuth,
} from './web-bot-auth.js';

/** The RFC 9421 Ed25519 test key, which the Web Bot Auth draft's examples use. Tests only. */
const TEST_KEY = {
  kty: 'OKP',
  crv: 'Ed25519',
  d: 'n4Ni-HpISpVObnQMW0wOhCKROaIKqKtW_2ZYb2p9KcU',
  x: 'JrQLj5P_89iXES9-vFgrIy29clF9CC_oPPsw3c5D0bs',
};
const DIRECTORY = `https://scanner.example${KEY_DIRECTORY_PATH}`;

function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
}

/** Checks an Ed25519 signature over the RFC 9421 signature base, independently of the signer. */
async function verifies(base: string, signature: string): Promise<boolean> {
  const key = await crypto.subtle.importKey(
    'jwk',
    { kty: 'OKP', crv: 'Ed25519', x: TEST_KEY.x },
    { name: 'Ed25519' },
    false,
    ['verify'],
  );
  return crypto.subtle.verify(
    'Ed25519',
    key,
    fromBase64(signature),
    new TextEncoder().encode(base),
  );
}

describe('jwkThumbprint', () => {
  it('matches the RFC 8037 appendix A.3 test vector', async () => {
    expect(await jwkThumbprint({ x: '11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo' })).toBe(
      'kPrK_qmxVWaYVA9wwBF6Iuo3vVzz7TxHCTwXBygrS4k',
    );
  });
});

describe('createWebBotAuthSigner', () => {
  it('derives the keyid the Web Bot Auth draft gives for the RFC 9421 test key', async () => {
    const signer = await createWebBotAuthSigner(TEST_KEY, DIRECTORY);
    expect(signer.keyid).toBe('poqkLGiymh_W0uP6PZFw-dvez3QJT5SolqXBCW38r0U');
    expect(signer.publicJwk).toEqual({
      kty: 'OKP',
      crv: 'Ed25519',
      x: TEST_KEY.x,
      kid: 'poqkLGiymh_W0uP6PZFw-dvez3QJT5SolqXBCW38r0U',
      alg: 'EdDSA',
      use: 'sig',
    });
    expect(JSON.stringify(signer.publicJwk)).not.toContain(TEST_KEY.d);
  });

  it('signs @authority and the Signature-Agent member, valid for five minutes', async () => {
    const signer = await createWebBotAuthSigner(TEST_KEY, DIRECTORY);
    const now = new Date('2026-12-02T12:00:00Z');
    const headers = await signer.signRequest('https://Shop.Example/products/a?x=1', now);
    expect(headers['signature-agent']).toBe(`sig1="${DIRECTORY}"`);
    const input = headers['signature-input'] ?? '';
    expect(input).toMatch(
      /^sig1=\("@authority" "signature-agent";key="sig1"\);created=1796212800;expires=1796213100;keyid="poqkLGiymh_W0uP6PZFw-dvez3QJT5SolqXBCW38r0U";alg="ed25519";nonce="[A-Za-z0-9+/=]{88}";tag="web-bot-auth"$/,
    );
    const params = input.slice('sig1='.length);
    const signature = /^sig1=:([A-Za-z0-9+/=]+):$/.exec(headers.signature ?? '')?.[1] ?? '';
    const base = [
      '"@authority": shop.example',
      `"signature-agent";key="sig1": "${DIRECTORY}"`,
      `"@signature-params": ${params}`,
    ].join('\n');
    expect(await verifies(base, signature)).toBe(true);
    expect(await verifies(base.replace('shop.example', 'other.example'), signature)).toBe(false);
  });

  it('keeps a non-default port in @authority', async () => {
    const signer = await createWebBotAuthSigner(TEST_KEY, DIRECTORY);
    const headers = await signer.signRequest('https://shop.example:8443/', new Date(0));
    const params = (headers['signature-input'] ?? '').slice('sig1='.length);
    const signature = /^sig1=:(.+):$/.exec(headers.signature ?? '')?.[1] ?? '';
    const base = [
      '"@authority": shop.example:8443',
      `"signature-agent";key="sig1": "${DIRECTORY}"`,
      `"@signature-params": ${params}`,
    ].join('\n');
    expect(await verifies(base, signature)).toBe(true);
  });

  it('signs a key directory response over its authority and content digest', async () => {
    const signer = await createWebBotAuthSigner(TEST_KEY, DIRECTORY);
    const body = JSON.stringify({ keys: [signer.publicJwk] });
    const headers = await signer.signDirectory('Scanner.Example', body, new Date(0), 3600);
    const digest = new Uint8Array(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body)),
    );
    expect(headers['content-digest']).toBe(`sha-256=:${btoa(String.fromCharCode(...digest))}:`);
    const params = (headers['signature-input'] ?? '').slice('binding='.length);
    expect(params).toBe(
      '("@authority";req "content-digest");created=0;expires=3600;keyid="poqkLGiymh_W0uP6PZFw-dvez3QJT5SolqXBCW38r0U";alg="ed25519";tag="http-message-signatures-directory"',
    );
    const signature = /^binding=:(.+):$/.exec(headers.signature ?? '')?.[1] ?? '';
    const base = [
      '"@authority";req: scanner.example',
      `"content-digest": ${headers['content-digest'] ?? ''}`,
      `"@signature-params": ${params}`,
    ].join('\n');
    expect(await verifies(base, signature)).toBe(true);
  });

  it('refuses a key that is not an Ed25519 private JWK, and a directory without HTTPS', async () => {
    await expect(createWebBotAuthSigner({ ...TEST_KEY, d: undefined }, DIRECTORY)).rejects.toThrow(
      /Ed25519 private JWK/,
    );
    await expect(createWebBotAuthSigner({ kty: 'EC' }, DIRECTORY)).rejects.toThrow(/Ed25519/);
    await expect(
      createWebBotAuthSigner(TEST_KEY, `http://scanner.example${KEY_DIRECTORY_PATH}`),
    ).rejects.toThrow(/HTTPS/);
  });
});

describe('withWebBotAuth', () => {
  it('signs every request for its own host and keeps the other headers', async () => {
    const signer = await createWebBotAuthSigner(TEST_KEY, DIRECTORY);
    const seen: { url: string; headers: Headers }[] = [];
    const base: FetchLike = (input, init) => {
      seen.push({ url: input, headers: new Headers(init.headers) });
      return Promise.resolve(new Response('ok'));
    };
    const fetch = withWebBotAuth(base, signer);
    await fetch('https://a.example/', { headers: { 'user-agent': 'AgenticReadinessScanner/1' } });
    await fetch('https://b.example/next', {
      headers: { 'user-agent': 'AgenticReadinessScanner/1' },
    });
    expect(seen.map((request) => request.headers.get('user-agent'))).toEqual([
      'AgenticReadinessScanner/1',
      'AgenticReadinessScanner/1',
    ]);
    for (const request of seen) {
      expect(request.headers.get('signature-agent')).toBe(`sig1="${DIRECTORY}"`);
      expect(request.headers.get('signature')).toMatch(/^sig1=:.+:$/);
    }
    // A fresh nonce per request, so no two signatures are alike.
    expect(seen[0]?.headers.get('signature-input')).not.toBe(
      seen[1]?.headers.get('signature-input'),
    );
  });
});
