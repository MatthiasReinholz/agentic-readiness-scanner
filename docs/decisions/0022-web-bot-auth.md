# 0022 The hosted scanner signs its requests with Web Bot Auth

Date: 2026-12-02. Status: accepted. Builds on [0010](0010-honest-fetch.md) and [0020](0020-crawler-registry.md), which named this as the honest way for sites to recognise the scanner.

## Context

The scanner names itself in its User-Agent and never impersonates another agent (decision 0010). Bot managers do not trust a name: they verify the large crawlers by published IP ranges or by signed requests, and treat everything else as unverified. A store behind such a product refuses the scanner, so its report can only say that it is unreachable. That is a true and useful finding, but it leaves a merchant who wants a full report no way to let the scanner in on purpose.

A scan of coop.ch on 2026-12-02 showed both sides of this. From an ordinary network, DataDome answered every request with a 403 challenge. From the hosted scanner's network, which leaves through Cloudflare's, it sent no answer at all. Neither can be fixed from the scanner's side without disguising it, and disguising it would also misreport what agents meet.

Web Bot Auth (draft-ietf-webbotauth-httpsig-protocol-01, adopted by the IETF webbotauth working group) lets an agent sign its requests with HTTP Message Signatures (RFC 9421) and publish its public key in a directory. Cloudflare verifies such signatures and lets site owners allow a verified bot. DataDome documents that it verifies signed agents too. Both register bots through a submission form.

## Decision

**The hosted scanner signs every request** when the Space has the secret `WEB_BOT_AUTH_PRIVATE_KEY`, an Ed25519 private JWK. `withWebBotAuth` in `packages/core/src/http/web-bot-auth.ts` wraps the platform fetch, so every request a scan sends is signed for its own host, redirect hops and probes of other hosts included. The fetcher is unchanged. Each request carries:

- `Signature-Agent: sig1="https://<host>/.well-known/http-message-signatures-directory"`, the Dictionary form the draft requires. Its member points straight at the key directory.
- `Signature-Input` covering `"@authority"` and `"signature-agent";key="sig1"`, with `created`, `expires` five minutes later, the JWK thumbprint as `keyid` (RFC 8037 appendix A.3), `alg="ed25519"`, a fresh 64-byte nonce and `tag="web-bot-auth"`.
- `Signature`, the Ed25519 signature over that base.

**The key directory** is served by the app at `/.well-known/http-message-signatures-directory` as `application/http-message-signatures-directory+json`. It holds the public key with `kid` set to its thumbprint, plus any public keys listed in `WEB_BOT_AUTH_PREVIOUS_PUBLIC_KEYS` while a rotation runs out. The response is itself signed (`tag="http-message-signatures-directory"`, covering `"@authority";req` and `content-digest`), as the draft recommends and Cloudflare requires. It may be cached for an hour.

**The signature adds proof, never a disguise.** The User-Agent stays `AgenticReadinessScanner/<version>`, robots.txt is still honoured for that name, and nothing else about a request changes. A store that does nothing sees the same scanner as before. A store that allows the signed scanner in its bot manager gets a report of its real pages, which is what the owner asked for.

**Only the hosted scanner signs.** Its key is the operator's identity and a Space secret. The CLI and the local MCP server run on other people's machines and stay unsigned; the core API would let them sign with a key of their own later.

The implementation uses Web Crypto only (Ed25519 runs in the worker and in Node). Its output is checked against Cloudflare's reference library (`web-bot-auth` 0.2.0) and the draft's test key, and Cloudflare's production validator answers a signature from an unregistered key with "unknown public key" (HTTP 401), not as malformed (400).

## Alternatives considered

- **The bare-string Signature-Agent.** Cloudflare's documentation still describes `Signature-Agent: "https://…"` and says the Dictionary form fails. The draft deprecates the bare string and requires the Dictionary, Cloudflare's own reference implementation sends it, and Cloudflare's validator accepts it. The scanner follows the draft.
- **Covering the method, path or query too.** The draft recommends narrowing a signature, but Cloudflare rejects some of those components and the scanner's requests are all reads. Five minutes of validity and a nonce bound the replay risk instead.
- **A relay on another network** for hosts that do not answer the hosted scanner. It would turn some silent hosts into a true "refused" report, but never let the scanner past a block. It stays an option.
- **Using a third-party signing service.** The signature is the scanner's identity; it is made where the scanner runs.

## Consequences

Signing starts once the secret is set; until then nothing changes. Verification by bot managers needs registration: the owner submits the directory URL through Cloudflare's Bot Submission Form and DataDome's AI agent verification form. Until a vendor has accepted the key, its customers see a well-formed signature from an unknown key, which is treated like no signature.

Each request costs one Ed25519 signature, a fraction of a millisecond. A lost key is replaced by rotating: publish the new key, sign with it, and drop the old one from the directory. Removal deactivates a key once cached directories expire; it is not a revocation.

Whether signing gets past a block depends on the store: the owner has to allow the scanner, and a network-level drop like coop.ch's may happen before any signature is read.
