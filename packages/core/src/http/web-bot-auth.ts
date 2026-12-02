/**
 * Web Bot Auth: signing the scanner's requests with HTTP Message Signatures (RFC 9421) so
 * a site or its bot manager can verify that a request really comes from this scanner, and
 * allow it on purpose (draft-ietf-webbotauth-httpsig-protocol-01). The scanner still names
 * itself in its User-Agent; the signature only proves that name. It never impersonates
 * another agent, signed or not (decision 0010).
 *
 * Every request carries
 * - `Signature-Agent: sig1="<directory URL>"`, a Dictionary whose member points at the
 *   JSON Web Key Set that holds the public key,
 * - `Signature-Input: sig1=("@authority" "signature-agent";key="sig1");created=…;
 *   expires=…;keyid="<JWK thumbprint>";alg="ed25519";nonce="…";tag="web-bot-auth"`,
 * - `Signature: sig1=:<base64 Ed25519 signature>:`.
 *
 * The key directory is the JWK Set, served with its own signature (`tag=
 * "http-message-signatures-directory"`, covering `"@authority";req` and
 * `content-digest`), as the draft recommends and Cloudflare requires.
 *
 * Web Crypto only: Ed25519 signing runs in the hosted worker and in Node.
 */
import type { FetchLike } from './budgeted-fetcher.js';

/** The tag that marks a signature as Web Bot Auth. */
export const WEB_BOT_AUTH_TAG = 'web-bot-auth';
/** The tag of the signature on a key directory response. */
export const DIRECTORY_SIGNATURE_TAG = 'http-message-signatures-directory';
/** The well-known path of a key directory, and the media type it is served with. */
export const KEY_DIRECTORY_PATH = '/.well-known/http-message-signatures-directory';
export const KEY_DIRECTORY_MEDIA_TYPE = 'application/http-message-signatures-directory+json';

/** The label of the scanner's one signature on each request. */
const LABEL = 'sig1';
/** How long a request signature is valid: long enough for clock skew, short for replay. */
const REQUEST_VALIDITY_SECONDS = 300;

/** A public Ed25519 key as JSON Web Key (RFC 8037). */
export interface Ed25519PublicJwk {
  kty: 'OKP';
  crv: 'Ed25519';
  x: string;
  kid?: string;
  alg?: string;
  use?: string;
}

/** A private Ed25519 key as JSON Web Key: the public members plus `d`. */
export interface Ed25519PrivateJwk extends Ed25519PublicJwk {
  d: string;
}

export interface WebBotAuthSigner {
  /** The JWK SHA-256 thumbprint of the public key (RFC 8037 A.3), base64url. */
  readonly keyid: string;
  /** The public key as it is published in the directory, `kid` set to the thumbprint. */
  readonly publicJwk: Ed25519PublicJwk;
  /** The URL of the key directory, sent as the Signature-Agent member. */
  readonly directoryUrl: string;
  /** The Signature-Agent, Signature-Input and Signature headers for a request to `url`. */
  signRequest(url: string, now?: Date): Promise<Record<string, string>>;
  /**
   * The Content-Digest, Signature-Input and Signature headers for a key directory
   * response with `body`, served on `authority` (the host the directory was requested on).
   */
  signDirectory(
    authority: string,
    body: string,
    now?: Date,
    validitySeconds?: number,
  ): Promise<Record<string, string>>;
}

const encoder = new TextEncoder();

function base64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function base64url(bytes: Uint8Array): string {
  return base64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function isEd25519PrivateJwk(value: unknown): value is Ed25519PrivateJwk {
  if (typeof value !== 'object' || value === null) return false;
  const jwk = value as Record<string, unknown>;
  return (
    jwk.kty === 'OKP' &&
    jwk.crv === 'Ed25519' &&
    typeof jwk.x === 'string' &&
    jwk.x !== '' &&
    typeof jwk.d === 'string' &&
    jwk.d !== ''
  );
}

/**
 * The JWK SHA-256 thumbprint of an Ed25519 key: SHA-256 over the required members in
 * lexicographic order, `{"crv":"Ed25519","kty":"OKP","x":"…"}` (RFC 7638 section 3,
 * RFC 8037 appendix A.3), base64url without padding.
 */
export async function jwkThumbprint(jwk: Pick<Ed25519PublicJwk, 'x'>): Promise<string> {
  const canonical = `{"crv":"Ed25519","kty":"OKP","x":"${jwk.x}"}`;
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(canonical));
  return base64url(new Uint8Array(digest));
}

/** `@authority` as RFC 9421 section 2.2.3 defines it: the host, lowercased, port only if not the default. */
export function authorityOf(url: string): string {
  const parsed = new URL(url);
  return parsed.host.toLowerCase();
}

/** A Structured Field String (RFC 9651 section 3.3.3), quoted and escaped. */
function sfString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** A fresh nonce per request: 64 random bytes, base64, as the reference implementation expects. */
function randomNonce(): string {
  const bytes = new Uint8Array(64);
  crypto.getRandomValues(bytes);
  return base64(bytes);
}

/**
 * Creates the scanner's signer from its private key and the URL of its key directory.
 * Throws when the key is not an Ed25519 private JWK, so a misconfigured host fails loudly
 * at start instead of sending unverifiable signatures.
 */
export async function createWebBotAuthSigner(
  privateJwk: unknown,
  directoryUrl: string,
): Promise<WebBotAuthSigner> {
  if (!isEd25519PrivateJwk(privateJwk)) {
    throw new Error(
      'the Web Bot Auth key must be an Ed25519 private JWK (kty OKP, crv Ed25519, x and d)',
    );
  }
  const directory = new URL(directoryUrl);
  if (directory.protocol !== 'https:') {
    throw new Error('the Web Bot Auth key directory must be served over HTTPS');
  }
  const key = await crypto.subtle.importKey(
    'jwk',
    { kty: 'OKP', crv: 'Ed25519', x: privateJwk.x, d: privateJwk.d },
    { name: 'Ed25519' },
    false,
    ['sign'],
  );
  const keyid = await jwkThumbprint(privateJwk);
  const publicJwk: Ed25519PublicJwk = {
    kty: 'OKP',
    crv: 'Ed25519',
    x: privateJwk.x,
    kid: keyid,
    alg: 'EdDSA',
    use: 'sig',
  };
  const signatureAgent = `${LABEL}=${sfString(directory.href)}`;

  const signBase = async (lines: string[]): Promise<string> => {
    const signature = await crypto.subtle.sign('Ed25519', key, encoder.encode(lines.join('\n')));
    return base64(new Uint8Array(signature));
  };

  return {
    keyid,
    publicJwk,
    directoryUrl: directory.href,

    async signRequest(url, now = new Date()) {
      const created = Math.floor(now.getTime() / 1000);
      const params =
        `("@authority" "signature-agent";key="${LABEL}")` +
        `;created=${String(created)};expires=${String(created + REQUEST_VALIDITY_SECONDS)}` +
        `;keyid=${sfString(keyid)};alg="ed25519";nonce=${sfString(randomNonce())}` +
        `;tag="${WEB_BOT_AUTH_TAG}"`;
      // RFC 9421 section 2.5: one line per covered component, then the parameters. A
      // Dictionary member's value is its serialized form, the quoted String.
      const signature = await signBase([
        `"@authority": ${authorityOf(url)}`,
        `"signature-agent";key="${LABEL}": ${sfString(directory.href)}`,
        `"@signature-params": ${params}`,
      ]);
      return {
        'signature-agent': signatureAgent,
        'signature-input': `${LABEL}=${params}`,
        signature: `${LABEL}=:${signature}:`,
      };
    },

    async signDirectory(authority, body, now = new Date(), validitySeconds = 86_400) {
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(body)));
      const contentDigest = `sha-256=:${base64(digest)}:`;
      const created = Math.floor(now.getTime() / 1000);
      const params =
        `("@authority";req "content-digest")` +
        `;created=${String(created)};expires=${String(created + validitySeconds)}` +
        `;keyid=${sfString(keyid)};alg="ed25519";tag="${DIRECTORY_SIGNATURE_TAG}"`;
      const signature = await signBase([
        `"@authority";req: ${authority.toLowerCase()}`,
        `"content-digest": ${contentDigest}`,
        `"@signature-params": ${params}`,
      ]);
      return {
        'content-digest': contentDigest,
        'signature-input': `binding=${params}`,
        signature: `binding=:${signature}:`,
      };
    },
  };
}

/**
 * Wraps a platform fetch so every request it sends, every redirect hop included, carries
 * a fresh Web Bot Auth signature for the host it goes to.
 */
export function withWebBotAuth(fetch: FetchLike, signer: WebBotAuthSigner): FetchLike {
  return async (input, init) => {
    const signed = await signer.signRequest(input);
    const headers = new Headers(init.headers);
    for (const [name, value] of Object.entries(signed)) headers.set(name, value);
    return fetch(input, { ...init, headers });
  };
}
