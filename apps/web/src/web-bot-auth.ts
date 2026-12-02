/**
 * The hosted scanner's Web Bot Auth identity (decision 0022): its signing key, the fetch
 * that signs every request a scan sends, and the key directory that lets a site or its bot
 * manager verify those signatures. Without a key configured, nothing is signed and the
 * directory answers 404, so a deployment without the secret behaves as before.
 */
import {
  createWebBotAuthSigner,
  KEY_DIRECTORY_MEDIA_TYPE,
  KEY_DIRECTORY_PATH,
  withWebBotAuth,
  type FetchLike,
  type WebBotAuthSigner,
} from '@agentic-readiness/core';
import type { Hono } from 'hono';

import type { AppConfig } from './config.js';

/** How long verifiers may cache the directory; a rotated key is picked up within it. */
const DIRECTORY_MAX_AGE_SECONDS = 3_600;
/** The directory's own signature outlives any cached copy of it. */
const DIRECTORY_SIGNATURE_SECONDS = 86_400;

/** Web Bot Auth settings read from the environment. */
export interface WebBotAuthConfig {
  /** WEB_BOT_AUTH_PRIVATE_KEY: the signing key, an Ed25519 private JWK. */
  privateJwk: unknown;
  /**
   * WEB_BOT_AUTH_PREVIOUS_PUBLIC_KEYS: public JWKs still published while a rotation runs
   * out, so verifiers holding a cached signature can still check it. Never signed with.
   */
  previousPublicKeys: Record<string, unknown>[];
}

function parseJson(name: string, raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    console.error(`[web-bot-auth] ${name} is not valid JSON; requests are not signed`);
    return undefined;
  }
}

/** Reads the settings, or null when no key is configured or it is unreadable. */
export function webBotAuthFromEnv(
  env: Record<string, string | undefined>,
): WebBotAuthConfig | null {
  const raw = env.WEB_BOT_AUTH_PRIVATE_KEY?.trim();
  if (!raw) return null;
  const privateJwk = parseJson('WEB_BOT_AUTH_PRIVATE_KEY', raw);
  if (privateJwk === undefined) return null;
  const previousRaw = env.WEB_BOT_AUTH_PREVIOUS_PUBLIC_KEYS?.trim();
  const previous = previousRaw ? parseJson('WEB_BOT_AUTH_PREVIOUS_PUBLIC_KEYS', previousRaw) : [];
  const previousPublicKeys = Array.isArray(previous)
    ? previous
        .filter(
          (key): key is Record<string, unknown> =>
            typeof key === 'object' && key !== null && !Array.isArray(key),
        )
        // A private member never leaves the server, even if it was pasted by mistake.
        .map((key) => Object.fromEntries(Object.entries(key).filter(([name]) => name !== 'd')))
    : [];
  return { privateJwk, previousPublicKeys };
}

export interface HostedWebBotAuth {
  /** The signer, or null when signing is off or the key could not be loaded. */
  readonly signer: Promise<WebBotAuthSigner | null>;
  /** The platform fetch, signing every request when a key is configured. */
  fetch(base: FetchLike): FetchLike;
  /** Serves the signed key directory at the well-known path. */
  route(app: Hono): void;
}

export function hostedWebBotAuth(config: AppConfig): HostedWebBotAuth {
  const settings = config.webBotAuth;
  const directoryUrl = `${config.baseUrl}${KEY_DIRECTORY_PATH}`;
  const signer: Promise<WebBotAuthSigner | null> = settings
    ? createWebBotAuthSigner(settings.privateJwk, directoryUrl).catch((error: unknown) => {
        console.error(
          `[web-bot-auth] the signing key could not be loaded, so requests are not signed: ${error instanceof Error ? error.message : String(error)}`,
        );
        return null;
      })
    : Promise.resolve(null);

  return {
    signer,
    fetch(base) {
      if (!settings) return base;
      return async (input, init) => {
        const loaded = await signer;
        return loaded ? withWebBotAuth(base, loaded)(input, init) : base(input, init);
      };
    },
    route(app) {
      app.get(KEY_DIRECTORY_PATH, async (c) => {
        const loaded = await signer;
        if (!loaded) return c.notFound();
        const body = JSON.stringify({
          keys: [loaded.publicJwk, ...(settings?.previousPublicKeys ?? [])],
        });
        const signature = await loaded.signDirectory(
          new URL(c.req.url).host,
          body,
          new Date(),
          DIRECTORY_SIGNATURE_SECONDS,
        );
        return c.body(body, 200, {
          'content-type': KEY_DIRECTORY_MEDIA_TYPE,
          'cache-control': `public, max-age=${String(DIRECTORY_MAX_AGE_SECONDS)}`,
          ...signature,
        });
      });
    },
  };
}
