import { KEY_DIRECTORY_MEDIA_TYPE, KEY_DIRECTORY_PATH } from '@agentic-readiness/core';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

import { configFromEnv } from './config.js';
import { hostedWebBotAuth, webBotAuthFromEnv } from './web-bot-auth.js';

/** The RFC 9421 Ed25519 test key. Tests only: never a production key. */
const TEST_KEY = {
  kty: 'OKP',
  crv: 'Ed25519',
  d: 'n4Ni-HpISpVObnQMW0wOhCKROaIKqKtW_2ZYb2p9KcU',
  x: 'JrQLj5P_89iXES9-vFgrIy29clF9CC_oPPsw3c5D0bs',
};
const BASE = 'https://scanner.example';

function setup(env: Record<string, string>) {
  const config = configFromEnv({ APP_BASE_URL: BASE, ...env });
  const auth = hostedWebBotAuth(config);
  const app = new Hono();
  auth.route(app);
  return { config, auth, app };
}

describe('the hosted Web Bot Auth identity', () => {
  it('signs nothing and serves no directory without a key', async () => {
    const { auth, app } = setup({});
    expect(await auth.signer).toBeNull();
    expect((await app.request(`${BASE}${KEY_DIRECTORY_PATH}`)).status).toBe(404);
    const base = vi.fn(() => Promise.resolve(new Response('ok')));
    expect(auth.fetch(base)).toBe(base);
  });

  it('serves the public key as a signed JWK Set at the well-known path', async () => {
    const { app } = setup({
      WEB_BOT_AUTH_PRIVATE_KEY: JSON.stringify(TEST_KEY),
      WEB_BOT_AUTH_PREVIOUS_PUBLIC_KEYS: JSON.stringify([
        { kty: 'OKP', crv: 'Ed25519', x: 'old-key', d: 'must-not-leak' },
      ]),
    });
    const response = await app.request(`${BASE}${KEY_DIRECTORY_PATH}`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe(KEY_DIRECTORY_MEDIA_TYPE);
    expect(response.headers.get('cache-control')).toBe('public, max-age=3600');
    const body = await response.text();
    expect(body).not.toContain(TEST_KEY.d);
    expect(body).not.toContain('must-not-leak');
    expect(JSON.parse(body)).toEqual({
      keys: [
        {
          kty: 'OKP',
          crv: 'Ed25519',
          x: TEST_KEY.x,
          kid: 'poqkLGiymh_W0uP6PZFw-dvez3QJT5SolqXBCW38r0U',
          alg: 'EdDSA',
          use: 'sig',
        },
        { kty: 'OKP', crv: 'Ed25519', x: 'old-key' },
      ],
    });
    expect(response.headers.get('content-digest')).toMatch(/^sha-256=:.+:$/);
    expect(response.headers.get('signature-input')).toMatch(
      /^binding=\("@authority";req "content-digest"\);created=\d+;expires=\d+;keyid="poqkLGiymh_W0uP6PZFw-dvez3QJT5SolqXBCW38r0U";alg="ed25519";tag="http-message-signatures-directory"$/,
    );
    expect(response.headers.get('signature')).toMatch(/^binding=:.+:$/);
  });

  it('signs every request a scan sends, pointing at its own directory', async () => {
    const { auth } = setup({ WEB_BOT_AUTH_PRIVATE_KEY: JSON.stringify(TEST_KEY) });
    const seen: Headers[] = [];
    const fetch = auth.fetch((_input, init) => {
      seen.push(new Headers(init.headers));
      return Promise.resolve(new Response('ok'));
    });
    await fetch('https://shop.example/', { headers: { 'user-agent': 'AgenticReadinessScanner' } });
    expect(seen[0]?.get('signature-agent')).toBe(`sig1="${BASE}${KEY_DIRECTORY_PATH}"`);
    expect(seen[0]?.get('signature-input')).toMatch(/tag="web-bot-auth"$/);
    expect(seen[0]?.get('user-agent')).toBe('AgenticReadinessScanner');
  });

  it('keeps scanning unsigned when the key cannot be loaded', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(webBotAuthFromEnv({ WEB_BOT_AUTH_PRIVATE_KEY: '{not json' })).toBeNull();
    const { auth, app } = setup({ WEB_BOT_AUTH_PRIVATE_KEY: JSON.stringify({ kty: 'EC' }) });
    expect(await auth.signer).toBeNull();
    expect((await app.request(`${BASE}${KEY_DIRECTORY_PATH}`)).status).toBe(404);
    const seen: Headers[] = [];
    await auth.fetch((_input, init) => {
      seen.push(new Headers(init.headers));
      return Promise.resolve(new Response('ok'));
    })('https://shop.example/', {});
    expect(seen[0]?.has('signature')).toBe(false);
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });
});
