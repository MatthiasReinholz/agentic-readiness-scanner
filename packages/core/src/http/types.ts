/**
 * The fetch boundary. Checks never call fetch directly; they go through a Fetcher that
 * enforces the request budget, timeouts, size caps, redirect limits and URL policy, and
 * caches every response for the lifetime of a scan so two checks never fetch twice.
 */
/** POST exists for one purpose: a read-only JSON-RPC probe of an MCP endpoint the site advertises. */
export type HttpMethod = 'GET' | 'HEAD' | 'OPTIONS' | 'POST';

export interface FetchOptions {
  method?: HttpMethod;
  headers?: Record<string, string>;
  /** Request body, POST only. */
  body?: string;
}

export interface FetchedResponse {
  /** The URL that was requested. */
  url: string;
  /** The URL that answered, after redirects. */
  finalUrl: string;
  /** HTTP status, or 0 when no response was received (see `error`). */
  status: number;
  /** Lower-cased header names. Multi-valued headers are joined with ", ". */
  headers: Record<string, string>;
  body: string;
  bytes: number;
  truncated: boolean;
  redirects: number;
  /**
   * Time the request spent on the network: from sending it to having the answer, summed
   * over redirect hops and a retry. The scanner's own politeness waits and the pause
   * before a retry are not included, so this is how long the store took, not the scanner.
   */
  durationMs: number;
  fromCache: boolean;
  /**
   * Network, timeout or policy error message when status is 0. A response with a status
   * may carry one too, when the body arrived but could not be decoded as declared (for
   * example a gzip sitemap that did not inflate); the body is then the raw text.
   */
  error?: string;
  /** True when this is the outcome of the one retry after a transport error, 429 or 503. */
  retried?: boolean;
  /**
   * True when status is 0 because the server sent nothing before the request's own
   * timeout ran out: it accepted the request, or dropped it, without ever answering. A
   * refused connection or a failed DNS lookup is an error without this flag.
   */
  timedOut?: boolean;
  /**
   * The URLs that answered with a redirect on the way to `finalUrl`, in order, starting
   * with the requested URL. Absent when the request was not redirected or the fetcher
   * does not record it. Lets the fetcher answer a later request for one of them from cache.
   */
  hops?: string[];
}

/** A request that did not succeed: no response after the retry, or a final 429. */
export interface FetchFailure {
  url: string;
  /** 0 for no response, otherwise the final HTTP status (429). */
  status: number;
  /** The error text, or the status with its Retry-After when the server sent one. */
  reason: string;
}

export interface Fetcher {
  fetch(url: string, options?: FetchOptions): Promise<FetchedResponse>;
  /** Requests actually sent (cache hits excluded). */
  readonly requestCount: number;
  readonly budget: number;
  /**
   * Requests that did not succeed, in order, for the scan warnings. Optional so fetchers
   * that answer from a recording need not keep one; a policy refusal is not a failure.
   */
  readonly failures?: readonly FetchFailure[];
}

export class BudgetExhaustedError extends Error {
  constructor(budget: number, message = `Request budget of ${budget} exhausted`) {
    super(message);
    this.name = 'BudgetExhaustedError';
  }
}

/**
 * The store kept answering 429 after the scanner backed off and retried: continuing would
 * only confirm what it already said. Treated like an exhausted budget by the runner, so
 * the remaining checks are skipped with this reason.
 */
export class RateLimitedError extends BudgetExhaustedError {
  constructor(public readonly count: number) {
    super(
      0,
      `the store answered 429 Too Many Requests ${count} times after the scanner backed off and retried, so the scan stopped to respect it`,
    );
    this.name = 'RateLimitedError';
  }
}

/**
 * The scan's wall-clock budget is used up: a hosted scan must answer within the platform's
 * request limit, so the remaining checks are skipped with this reason rather than lost
 * with the whole report.
 */
export class DeadlineExhaustedError extends BudgetExhaustedError {
  constructor(
    public readonly deadlineMs: number,
    /** What ran out, when it is not this one deadline (a resumable scan's overall limits). */
    reason?: string,
  ) {
    super(0, reason ?? `the scan's time budget of ${Math.round(deadlineMs / 1000)} s was used up`);
    this.name = 'DeadlineExhaustedError';
  }
}

/**
 * One step of a resumable scan used up its own time or request allowance. Not a budget
 * error: the check it interrupted is not skipped but runs again in the next step, so
 * nothing that handles BudgetExhaustedError may catch it.
 */
export class StepDeadlineError extends Error {
  constructor(reason: string) {
    super(`this scan step is out of ${reason}, so the scan continues in the next step`);
    this.name = 'StepDeadlineError';
  }
}

/**
 * Where a resumable scan keeps response bodies between steps, decided by the host: a
 * key-value store, object storage or nothing. Keys are opaque and stable for one request
 * (method, URL, headers); scope them to one scan, since a hit is never counted as a
 * request. Values are the responses as fetched, bodies included.
 */
export interface ResponseCache {
  get(key: string): Promise<FetchedResponse | null | undefined>;
  set(key: string, response: FetchedResponse): Promise<void>;
}

export class BlockedUrlError extends Error {
  constructor(url: string, reason: string) {
    super(`Refusing to fetch ${url}: ${reason}`);
    this.name = 'BlockedUrlError';
  }
}

export function contentType(response: FetchedResponse): string {
  return (response.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
}

export function isOk(response: FetchedResponse): boolean {
  return response.status >= 200 && response.status < 300;
}
