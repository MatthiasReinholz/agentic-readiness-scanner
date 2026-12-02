import { DEFAULT_USER_AGENT } from '../version.js';
import {
  BlockedUrlError,
  BudgetExhaustedError,
  type FetchFailure,
  type FetchOptions,
  type FetchedResponse,
  type Fetcher,
  DeadlineExhaustedError,
  RateLimitedError,
  StepDeadlineError,
  type ResponseCache,
} from './types.js';
import { assertPublicUrl } from './url-policy.js';

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface BudgetedFetcherOptions {
  /** The platform fetch. Defaults to globalThis.fetch. */
  fetch?: FetchLike;
  /** Maximum requests per scan, redirects, retries and cache misses included. */
  budget?: number;
  timeoutMs?: number;
  maxBodyBytes?: number;
  maxRedirects?: number;
  userAgent?: string;
  /**
   * Minimum time between two consecutive network requests of the same scan (cache hits
   * excluded). A politeness measure: a scan sends a few dozen requests one after the
   * other, and bot management on real stores started answering 429 with a challenge after
   * the first dozen when they arrived back to back. Requests are sequential, never
   * parallel. Defaults to 150 ms; tests pass 0.
   */
  minIntervalMs?: number;
  /**
   * Wall-clock budget for the whole scan, in milliseconds from construction. Once it is
   * used up every further request throws DeadlineExhaustedError and the runner skips the
   * remaining checks with that reason; the per-request timeout is capped to what is left.
   * Hosted scans set it below the platform's request limit. Unset means no deadline.
   */
  deadlineMs?: number;
  /** The message requests carry once `deadlineMs` is used up, when another limit set it. */
  deadlineReason?: string;
  /**
   * Resumable scans: the wall-clock allowance of this step, from construction. When it is
   * used up a request throws StepDeadlineError instead of DeadlineExhaustedError, so the
   * interrupted check runs again in the next step rather than being skipped.
   */
  stepDeadlineMs?: number;
  /** Resumable scans: the most requests this step may send before StepDeadlineError. */
  stepBudget?: number;
  /**
   * Resumable scans: requests already counted in earlier steps, by request key, with the
   * number of sends each took (redirect hops and retries included). Sending one of them
   * again refills the cache and is paced, but never counted twice.
   */
  counted?: Readonly<Record<string, number>>;
  /** Resumable scans: the politeness state the previous step ended with. */
  politeness?: PolitenessState;
  /** Resumable scans: where responses are kept between steps, when the host has a place. */
  cache?: ResponseCache;
  /** Failures recorded by earlier steps, so the scan warnings list them once. */
  failures?: readonly FetchFailure[];
}

/** What pacing and backing off need to carry from one step of a scan to the next. */
export interface PolitenessState {
  interval_ms: number;
  rate_limits: number;
  last_sent_at: number;
}

/**
 * A short, stable key for one request (method, URL, headers, body): FNV-1a 64-bit in hex,
 * computed with BigInt, so it is the same in Node and in workers.
 */
export function requestKey(raw: string): string {
  let hash = 0xcbf29ce484222325n;
  for (let index = 0; index < raw.length; index += 1) {
    hash ^= BigInt(raw.charCodeAt(index));
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, '0');
}

/** The key under which a GET answer is found by a URL it passed through: normalized URL and headers. */
function aliasKey(url: string, headerKey: string): string {
  let normalized = url;
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    normalized = parsed.href;
  } catch {
    // an unparsable URL keeps its spelling; it never matches a hop
  }
  return `${normalized} ${headerKey}`;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const RETRY_STATUSES = new Set([429, 503]);
const GZIP_TYPES = new Set(['application/gzip', 'application/x-gzip']);
/** Wait before the one retry of a request that got no response at all. */
const TRANSPORT_RETRY_MS = 500;
/** Wait before the one retry of a 429 or 503 that carries no Retry-After. */
const DEFAULT_RETRY_MS = 1_000;
/** Final 429s after which the scan stops instead of asking again. */
const PERSISTENT_RATE_LIMIT_STOP = 3;
/** A Retry-After longer than this is honoured by not retrying at all. */
const MAX_RETRY_AFTER_MS = 5_000;
/**
 * What a browser asks for. JSON is covered by the wildcard on purpose: PrestaShop's front
 * controller answers a page request whose Accept names application/json with an empty
 * body, as if it were an AJAX call. Checks that want JSON send their own Accept.
 */
const DEFAULT_ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';

/**
 * The decoder for a response's declared charset. Pages that still declare ISO-8859-1 or
 * Windows-1252 would otherwise lose every accented character; unknown labels fall back to
 * UTF-8, which is also the default when no charset is declared.
 */
export function decoderFor(contentTypeHeader: string | null): TextDecoder {
  const label = /;\s*charset\s*=\s*["']?([^"';\s]+)/i.exec(contentTypeHeader ?? '')?.[1];
  if (label) {
    try {
      return new TextDecoder(label, { fatal: false });
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
    }
  }
  return new TextDecoder('utf-8', { fatal: false });
}

/**
 * The wait a Retry-After header asks for, in milliseconds: delay-seconds or an HTTP date
 * (RFC 9110 section 10.2.3). Null when the header is absent or unreadable.
 */
export function retryAfterMs(header: string | null, now: number = Date.now()): number | null {
  if (header === null) return null;
  const value = header.trim();
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, date - now);
}

/**
 * `Name: message`, plus the cause's message or code when there is one. The platform
 * fetch reports every transport problem as `TypeError: fetch failed` and keeps the
 * part that matters (ECONNRESET, ETIMEDOUT, a TLS code) in `cause`.
 */
export function describeFetchError(error: unknown): string {
  if (error instanceof BlockedUrlError) return error.message;
  if (!(error instanceof Error)) return String(error);
  const cause = causeText(error.cause);
  return `${error.name}: ${error.message}${cause ? ` (${cause})` : ''}`;
}

function causeText(cause: unknown): string | null {
  if (cause === undefined || cause === null) return null;
  if (cause instanceof Error) {
    if (cause.message) return cause.message;
    const code = (cause as { code?: unknown }).code;
    return typeof code === 'string' ? code : cause.name;
  }
  return typeof cause === 'string' ? cause : JSON.stringify(cause);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface ReadBody {
  body: string;
  bytes: number;
  truncated: boolean;
  /** Set when the body arrived but could not be decoded as declared; the body is then the raw text. */
  error?: string;
}

interface RawChunks {
  chunks: Uint8Array<ArrayBuffer>[];
  bytes: number;
  truncated: boolean;
}

const EMPTY_BODY: ReadBody = { body: '', bytes: 0, truncated: false };

async function readChunks(
  stream: ReadableStream<Uint8Array<ArrayBuffer>>,
  maxBytes: number,
): Promise<RawChunks> {
  const reader = stream.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let bytes = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      chunks.push(value.subarray(0, value.byteLength - (bytes - maxBytes)));
      truncated = true;
      await reader.cancel();
      break;
    }
    chunks.push(value);
  }
  return { chunks, bytes, truncated };
}

function decodeChunks(chunks: readonly Uint8Array[], decoder: TextDecoder): string {
  const parts = chunks.map((chunk) => decoder.decode(chunk, { stream: true }));
  parts.push(decoder.decode());
  return parts.join('');
}

function startsWithGzipMagic(chunks: readonly Uint8Array[]): boolean {
  const head: number[] = [];
  for (const chunk of chunks) {
    for (const byte of chunk) {
      head.push(byte);
      if (head.length === 2) return head[0] === 0x1f && head[1] === 0x8b;
    }
  }
  return false;
}

/**
 * Whether a body is a gzip file rather than text: declared as application/gzip, served
 * from a `.gz` path (the sitemaps protocol allows compressed sitemaps), or starting with
 * the gzip magic bytes. This is a gzip file, not Content-Encoding, which the platform
 * fetch already removes.
 */
function isGzipFile(response: Response, finalUrl: string, raw: RawChunks): boolean {
  const type = (response.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase();
  if (type && GZIP_TYPES.has(type)) return true;
  if (new URL(finalUrl).pathname.toLowerCase().endsWith('.gz')) return true;
  return startsWithGzipMagic(raw.chunks);
}

function inflate(raw: RawChunks, maxBytes: number): Promise<RawChunks> {
  const source = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) {
      for (const chunk of raw.chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  return readChunks(source.pipeThrough(new DecompressionStream('gzip')), maxBytes);
}

/**
 * Reads a body up to the cap. A gzip file is inflated first and the cap applies to the
 * inflated bytes; a gzip file that does not inflate is kept as raw text with the problem
 * recorded, so the request still counts as answered.
 */
async function readLimited(
  response: Response,
  maxBytes: number,
  finalUrl: string,
): Promise<ReadBody> {
  if (!response.body) return EMPTY_BODY;
  const raw = await readChunks(response.body, maxBytes);
  const decoder = decoderFor(response.headers.get('content-type'));
  const asText = (): ReadBody => ({
    body: decodeChunks(raw.chunks, decoder),
    bytes: raw.bytes,
    truncated: raw.truncated,
  });
  if (!isGzipFile(response, finalUrl, raw)) return asText();
  try {
    const inflated = await inflate(raw, maxBytes);
    return {
      body: decodeChunks(inflated.chunks, decoder),
      bytes: inflated.bytes,
      truncated: inflated.truncated || raw.truncated,
    };
  } catch (error) {
    return {
      ...asText(),
      error: `gzip body did not inflate (${error instanceof Error ? error.message : String(error)}), kept as raw text`,
    };
  }
}

function headersToRecord(headers: Headers): Record<string, string> {
  const record: Record<string, string> = {};
  headers.forEach((value, key) => {
    const name = key.toLowerCase();
    record[name] = name in record ? `${record[name]}, ${value}` : value;
  });
  return record;
}

/** One attempt at one hop: either the platform fetch threw, or a response with its body read. */
/**
 * One attempt at one URL. `ms` is the time from sending the request to having its answer
 * (or giving up), without the politeness wait before it.
 */
type Attempt =
  | { error: unknown; timedOut: boolean; ms: number }
  | { response: Response; read: ReadBody; ms: number };

/**
 * A Fetcher backed by the platform fetch. Enforces the scan budget and URL policy,
 * follows redirects manually so every hop is policy-checked, caps body size, paces
 * requests, retries once on a transport error, 429 or 503, and caches responses per scan
 * keyed by method, URL and request headers.
 */
export class BudgetedFetcher implements Fetcher {
  readonly budget: number;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly deadlineMs: number | null;
  private readonly deadlineReason: string | undefined;
  private readonly startedAt = Date.now();
  private readonly maxBodyBytes: number;
  private readonly maxRedirects: number;
  private readonly userAgent: string;
  /** Current politeness interval; starts at the option and grows after a 429 (see backOff). */
  private intervalMs: number;
  private readonly cache = new Map<string, Promise<FetchedResponse>>();
  /** Successful GET answers by the URLs they passed through on the way (see rememberHops). */
  private readonly aliases = new Map<string, FetchedResponse>();
  private readonly failed: FetchFailure[] = [];
  /** Requests run one at a time, so the pacing interval holds even for concurrent callers. */
  private queue: Promise<unknown> = Promise.resolve();
  private lastSentAt = 0;
  private sent = 0;
  private readonly stepDeadlineMs: number | null;
  private readonly stepBudget: number | null;
  private sentThisStep = 0;
  private readonly responseCache: ResponseCache | null;
  /** Sends per request key, for this step and the steps before. */
  private readonly sends = new Map<string, number>();
  private readonly countedBefore: ReadonlySet<string>;

  constructor(options: BudgetedFetcherOptions = {}) {
    this.fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.budget = options.budget ?? 40;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.deadlineMs = options.deadlineMs ?? null;
    this.deadlineReason = options.deadlineReason;
    this.maxBodyBytes = options.maxBodyBytes ?? 2 * 1024 * 1024;
    this.maxRedirects = options.maxRedirects ?? 5;
    this.userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
    this.intervalMs = options.minIntervalMs ?? 150;
    this.stepDeadlineMs = options.stepDeadlineMs ?? null;
    this.stepBudget = options.stepBudget ?? null;
    this.responseCache = options.cache ?? null;
    for (const [key, count] of Object.entries(options.counted ?? {})) {
      this.sends.set(key, count);
      this.sent += count;
    }
    this.countedBefore = new Set(this.sends.keys());
    if (options.politeness) {
      this.intervalMs = options.politeness.interval_ms;
      this.persistentRateLimits = options.politeness.rate_limits;
      this.lastSentAt = options.politeness.last_sent_at;
    }
    this.failed.push(...(options.failures ?? []));
  }

  get requestCount(): number {
    return this.sent;
  }

  /** Requests counted so far, by key, with their sends: what a next step must not count again. */
  countedRequests(): Record<string, number> {
    return Object.fromEntries(this.sends);
  }

  /** The pacing and back-off state to hand to the next step. */
  politenessState(): PolitenessState {
    return {
      interval_ms: this.intervalMs,
      rate_limits: this.persistentRateLimits,
      last_sent_at: this.lastSentAt,
    };
  }

  /** The politeness interval in force now; grows after the store answers 429. */
  get currentIntervalMs(): number {
    return this.intervalMs;
  }

  /**
   * A 429 means the store wants fewer requests: the interval grows to a second, then to
   * two, for the rest of the scan. Backing off is the honest answer to being told so.
   */
  private backOff(): void {
    this.persistentRateLimits += 1;
    this.intervalMs = this.intervalMs < 1000 ? 1000 : Math.min(this.intervalMs * 2, 2000);
  }

  /** Final 429s so far; after PERSISTENT_RATE_LIMIT_STOP of them the scan stops. */
  private persistentRateLimits = 0;

  /** Requests that ended without a response after the retry, and every final 429. */
  get failures(): readonly FetchFailure[] {
    return this.failed;
  }

  async fetch(url: string, options: FetchOptions = {}): Promise<FetchedResponse> {
    const method = options.method ?? 'GET';
    const headers = Object.entries(options.headers ?? {})
      .map(([key, value]) => [key.toLowerCase(), value] as const)
      .sort(([a], [b]) => a.localeCompare(b));
    const body = method === 'POST' ? (options.body ?? '') : undefined;
    const headerKey = JSON.stringify(headers);
    const key = `${method} ${url} ${headerKey} ${body ?? ''}`;
    const cached = this.cache.get(key);
    if (cached) {
      return { ...(await cached), fromCache: true };
    }
    const alias = method === 'GET' ? this.aliases.get(aliasKey(url, headerKey)) : undefined;
    if (alias) {
      return { ...alias, fromCache: true };
    }
    const id = requestKey(key);
    const pending = this.enqueue(async () => {
      const stored = this.responseCache ? await this.responseCache.get(id) : null;
      if (stored) return stored;
      // A refill re-reads what an earlier step already recorded, failures included.
      const recorded = this.failed.length;
      const sendsBefore = this.sends.get(id);
      const sentBefore = this.sent;
      let response: FetchedResponse;
      try {
        response = await this.perform(url, method, Object.fromEntries(headers), body, id);
      } catch (error) {
        // Cut off mid-request (between redirect hops or before a retry): the next step
        // sends the whole request again, so nothing of it counts in this one.
        if (error instanceof StepDeadlineError) {
          this.sent = sentBefore;
          if (sendsBefore === undefined) this.sends.delete(id);
          else this.sends.set(id, sendsBefore);
          this.failed.length = recorded;
        }
        throw error;
      }
      if (this.countedBefore.has(id)) this.failed.length = recorded;
      if (this.responseCache) await this.responseCache.set(id, response);
      return response;
    });
    this.cache.set(key, pending);
    // A step that ends while this request waits must not leave it cached as an answer.
    pending.then(
      (response) => {
        if (method === 'GET') this.rememberHops(response, headerKey);
      },
      () => {
        if (this.cache.get(key) === pending) this.cache.delete(key);
      },
    );
    return pending;
  }

  /**
   * Every URL a successful GET passed through (the redirect hops and the final URL) was
   * itself requested with the same method and headers and answered on the way, so a later
   * plain GET of one of them with the same headers is answered from this response instead
   * of asking the store again: A3.7's host-variant probes and checks that ask for the home
   * page by its final URL cost nothing. Only 2xx answers are kept; an error, a 429 or a
   * refusal is asked again as before.
   */
  private rememberHops(response: FetchedResponse, headerKey: string): void {
    if (response.status < 200 || response.status >= 300 || response.error !== undefined) return;
    const chain = [...(response.hops ?? []), response.finalUrl];
    chain.forEach((hopUrl, index) => {
      const keyOf = aliasKey(hopUrl, headerKey);
      if (this.aliases.has(keyOf)) return;
      const served: FetchedResponse = {
        ...response,
        url: hopUrl,
        redirects: chain.length - 1 - index,
      };
      const remaining = chain.slice(index, -1);
      if (remaining.length > 0) served.hops = remaining;
      else delete served.hops;
      this.aliases.set(keyOf, served);
    });
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /**
   * Waits out the politeness interval, then counts the request against the budget. A
   * request an earlier step already counted (a refill) is paced but not counted again.
   */
  private async acquire(id: string): Promise<void> {
    const refill = this.countedBefore.has(id);
    if (this.stepBudget !== null && this.sentThisStep >= this.stepBudget) {
      throw new StepDeadlineError('requests');
    }
    if (this.stepDeadlineMs !== null && this.stepRemainingMs() <= 0) {
      throw new StepDeadlineError('time');
    }
    if (!refill && this.sent >= this.budget) {
      throw new BudgetExhaustedError(this.budget);
    }
    if (this.persistentRateLimits >= PERSISTENT_RATE_LIMIT_STOP) {
      throw new RateLimitedError(this.persistentRateLimits);
    }
    if (this.deadlineMs !== null && this.remainingMs() <= 0) {
      throw new DeadlineExhaustedError(this.deadlineMs, this.deadlineReason);
    }
    const wait = this.lastSentAt + this.intervalMs - Date.now();
    if (wait > 0) await sleep(Math.min(wait, this.remainingMs(), this.stepRemainingMs()));
    if (this.stepDeadlineMs !== null && this.stepRemainingMs() <= 0) {
      throw new StepDeadlineError('time');
    }
    if (this.deadlineMs !== null && this.remainingMs() <= 0) {
      throw new DeadlineExhaustedError(this.deadlineMs, this.deadlineReason);
    }
    this.sentThisStep += 1;
    if (!refill) {
      this.sent += 1;
      this.sends.set(id, (this.sends.get(id) ?? 0) + 1);
    }
    this.lastSentAt = Date.now();
  }

  /** Milliseconds left of this step's allowance; large when the scan is not stepped. */
  private stepRemainingMs(): number {
    if (this.stepDeadlineMs === null) return Number.MAX_SAFE_INTEGER;
    return this.startedAt + this.stepDeadlineMs - Date.now();
  }

  /** Milliseconds left of the wall-clock budget; large when there is none. */
  private remainingMs(): number {
    if (this.deadlineMs === null) return Number.MAX_SAFE_INTEGER;
    return this.startedAt + this.deadlineMs - Date.now();
  }

  /** The per-request timeout, never past the scan's deadline or the step's. */
  private requestTimeoutMs(): number {
    return Math.max(1, Math.min(this.timeoutMs, this.remainingMs(), this.stepRemainingMs()));
  }

  private async perform(
    url: string,
    method: FetchOptions['method'] & string,
    extraHeaders: Record<string, string>,
    requestBody: string | undefined,
    id: string,
  ): Promise<FetchedResponse> {
    // Time on the network only: every attempt and redirect hop from sending to answer,
    // without the politeness waits and the pause before a retry.
    let networkMs = 0;
    let current: URL;
    try {
      current = new URL(url);
      assertPublicUrl(current);
    } catch (error) {
      return this.failure(url, url, networkMs, error);
    }

    let retried = false;
    const hops: string[] = [];
    for (let hop = 0; hop <= this.maxRedirects; hop += 1) {
      let attempt = await this.attempt(current, method, extraHeaders, requestBody, id);
      networkMs += attempt.ms;
      const delay = retryDelayFor(attempt);
      const rateLimitedAgain =
        !('error' in attempt) && attempt.response.status === 429 && this.persistentRateLimits > 0;
      // A retry after a request that got no answer needs its full timeout to mean anything.
      // Cut short by the step's end, it would be thrown away and the whole request sent
      // again next step, where the same thing happens: a server that never answers would
      // stall the scan step after step. So in a stepped scan it is skipped when the step
      // has no room for it, and the first attempt's failure stands.
      const retryFits =
        !('error' in attempt) ||
        delay === null ||
        this.stepRemainingMs() - delay >= Math.min(this.timeoutMs, this.remainingMs());
      if (delay !== null && !retried && !rateLimitedAgain && retryFits && this.sent < this.budget) {
        retried = true;
        await sleep(delay);
        attempt = await this.attempt(current, method, extraHeaders, requestBody, id);
        networkMs += attempt.ms;
      }
      if ('error' in attempt) {
        return this.failure(
          url,
          current.href,
          networkMs,
          attempt.error,
          hop,
          retried,
          attempt.timedOut,
        );
      }
      const { response, read } = attempt;

      const location = response.headers.get('location');
      if (REDIRECT_STATUSES.has(response.status) && location) {
        try {
          const next = new URL(location, current);
          assertPublicUrl(next);
          hops.push(current.href);
          current = next;
        } catch (error) {
          return this.failure(url, current.href, networkMs, error, hop, retried);
        }
        continue;
      }

      if (response.status === 429) {
        this.backOff();
        const after = response.headers.get('retry-after');
        this.failed.push({
          url,
          status: 429,
          reason: `HTTP 429${after ? `, Retry-After: ${after}` : ''}${retried ? ' (after one retry)' : ''}`,
        });
      }
      return {
        url,
        finalUrl: current.href,
        status: response.status,
        headers: headersToRecord(response.headers),
        body: read.body,
        bytes: read.bytes,
        truncated: read.truncated,
        redirects: hop,
        durationMs: networkMs,
        fromCache: false,
        ...(read.error !== undefined ? { error: read.error } : {}),
        ...(retried ? { retried: true } : {}),
        ...(hops.length > 0 ? { hops } : {}),
      };
    }
    return this.failure(
      url,
      current.href,
      networkMs,
      new Error(`more than ${this.maxRedirects} redirects`),
      this.maxRedirects,
      retried,
    );
  }

  /** One request to one URL, body included unless it redirects. Never throws for transport problems. */
  private async attempt(
    current: URL,
    method: FetchOptions['method'] & string,
    extraHeaders: Record<string, string>,
    requestBody: string | undefined,
    id: string,
  ): Promise<Attempt> {
    await this.acquire(id);
    // The clock starts when the request leaves, not before the politeness wait: a store is
    // not slow because the scanner paused between two requests.
    const sentAt = Date.now();
    const elapsed = (): number => Date.now() - sentAt;
    const timeout = this.requestTimeoutMs();
    // The step's end, not the request timeout or the scan's deadline, sets this timeout.
    // When it fires, the store did not fail to answer: the step ran out, and the request
    // belongs to the next step rather than in the cache as a status-0 failure.
    const stepCapped =
      this.stepDeadlineMs !== null &&
      timeout < this.timeoutMs &&
      this.stepRemainingMs() < this.remainingMs();
    const signal = AbortSignal.timeout(timeout);
    const outOfStep = (): boolean => stepCapped && signal.aborted;
    let response: Response;
    try {
      response = await this.fetchImpl(current.href, {
        method,
        headers: { 'user-agent': this.userAgent, accept: DEFAULT_ACCEPT, ...extraHeaders },
        ...(requestBody !== undefined ? { body: requestBody } : {}),
        redirect: 'manual',
        signal,
      });
    } catch (error) {
      if (outOfStep()) throw new StepDeadlineError('time');
      return { error, timedOut: signal.aborted, ms: elapsed() };
    }
    if (REDIRECT_STATUSES.has(response.status) && response.headers.get('location')) {
      await response.body?.cancel();
      return { response, read: EMPTY_BODY, ms: elapsed() };
    }
    if (method === 'HEAD') {
      return { response, read: EMPTY_BODY, ms: elapsed() };
    }
    try {
      const read = await readLimited(response, this.maxBodyBytes, current.href);
      return { response, read, ms: elapsed() };
    } catch (error) {
      if (outOfStep()) throw new StepDeadlineError('time');
      // The body stream failed or timed out after the headers arrived; same outcome as
      // a failed request, and never an unhandled rejection cached for the whole scan. The
      // server did answer, so this is not a request that went unanswered.
      return { error, timedOut: false, ms: elapsed() };
    }
  }

  private failure(
    url: string,
    finalUrl: string,
    durationMs: number,
    error: unknown,
    redirects = 0,
    retried = false,
    timedOut = false,
  ): FetchedResponse {
    const message = describeFetchError(error);
    this.failed.push({ url, status: 0, reason: message });
    return {
      url,
      finalUrl,
      status: 0,
      headers: {},
      body: '',
      bytes: 0,
      truncated: false,
      redirects,
      durationMs,
      fromCache: false,
      error: message,
      ...(retried ? { retried: true } : {}),
      ...(timedOut ? { timedOut: true } : {}),
    };
  }
}

/**
 * How long to wait before the one retry, or null when the attempt is not retried: a
 * transport error waits 500 ms; a 429 or 503 waits what Retry-After asks when that is at
 * most five seconds, one second when the header is absent, and is not retried when the
 * server asks for longer.
 */
function retryDelayFor(attempt: Attempt): number | null {
  if ('error' in attempt) return TRANSPORT_RETRY_MS;
  if (!RETRY_STATUSES.has(attempt.response.status)) return null;
  const after = retryAfterMs(attempt.response.headers.get('retry-after'));
  if (after === null) return DEFAULT_RETRY_MS;
  return after <= MAX_RETRY_AFTER_MS ? after : null;
}
