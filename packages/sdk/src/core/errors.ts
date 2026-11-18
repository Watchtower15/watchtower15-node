// The SDK's errors (D10): the base, the two that need no answer, and the family of what an answer or the want of one makes.

import type { EpochMillis } from '../api/types.js';
import type { ResponseInfo } from '../http/response-info.js';
import type { IngestResult } from '../ingest/result.js';

const BRAND = Symbol.for('watchtower15.error');
const KINDS = Symbol.for('watchtower15.error.kinds');

/** The class names of a constructor and each class it extends, up to `Error`. */
function chainOf(ctor: abstract new (...args: never[]) => unknown): string[] {
  const names: string[] = [];
  let current: unknown = ctor;
  while (typeof current === 'function' && current !== Error && current !== Function.prototype) {
    names.push((current as { name: string }).name);
    current = Object.getPrototypeOf(current) as unknown;
  }
  return names;
}

/**
 * The base of everything the SDK throws. `instanceof` of this and of every subclass is decided by a `Symbol.for` brand and the class names an error carries,
 * not by the class object, so an error of the ESM build is an instance of the CommonJS build's class, and the other way round (D2, the dual-package hazard).
 */
export class WatchTower15Error extends Error {
  static override [Symbol.hasInstance](value: unknown): boolean {
    if (typeof value !== 'object' || value === null) {
      return false;
    }
    const carrier = value as Record<symbol, unknown>;
    const kinds = carrier[KINDS];
    return carrier[BRAND] === true && Array.isArray(kinds) && kinds.includes(this.name);
  }

  constructor(message: string) {
    super(message);
    this.name = new.target.name;
    Object.defineProperty(this, BRAND, { value: true });
    Object.defineProperty(this, KINDS, { value: chainOf(new.target) });
  }
}

/** A setting the SDK will not use: an option out of its bounds, a credential of the wrong shape or slot, a URL it refuses. Thrown before anything is sent. */
export class ConfigurationError extends WatchTower15Error {
  /** The option, argument or variable that is wrong, when one is named. */
  readonly option: string | null;

  constructor(message: string, option: string | null = null) {
    super(message);
    this.option = option;
  }
}

/** A payload the SDK refuses before sending it: a point or a line that breaks the API's rules. */
export class InvalidPayloadError extends WatchTower15Error {}

/** What an `APIError` carries beyond its message. */
export interface APIErrorInit {
  status?: number | null;
  code?: string | null;
  detail?: string | null;
  requestID?: string | null;
  headers?: Headers | null;
  problem?: Record<string, unknown>;
  retryAfter?: number | null;
  operation?: string;
  response?: ResponseInfo | null;
}

/**
 * A call WatchTower15 (or whatever answered in its place) did not accept: the base of the typed family (D10). It carries `status`, `code`, `detail`, `requestID`,
 * the answer's `headers`, the decoded `problem`, `retryAfter` (seconds), `operation`, `partialResult` (what a push that failed part way had accepted) and
 * `response`, the answer's `ResponseInfo` (`null` when nothing answered), so `rateLimit` reads the same on a failure as on a success. No request header, body or
 * credential is held anywhere on it, and the caught error of a failed `fetch` is never chained.
 */
export class APIError extends WatchTower15Error {
  readonly status: number | null;
  readonly code: string | null;
  readonly detail: string | null;
  readonly requestID: string | null;
  readonly headers: Headers | null;
  readonly problem: Record<string, unknown>;
  readonly retryAfter: number | null;
  readonly operation: string;
  readonly response: ResponseInfo | null;
  /** What the chunks accepted before this failure hold, for a push that failed part way. */
  partialResult: IngestResult | null = null;

  constructor(message: string, init: APIErrorInit = {}) {
    super(message);
    this.status = init.status ?? null;
    this.code = init.code ?? null;
    this.detail = init.detail ?? null;
    this.requestID = init.requestID ?? null;
    this.headers = init.headers ?? null;
    this.problem = init.problem ?? {};
    this.retryAfter = init.retryAfter ?? null;
    this.operation = init.operation ?? '';
    this.response = init.response ?? null;
  }
}

/** What an `APIConnectionError` adds. */
export interface APIConnectionErrorInit extends APIErrorInit {
  wasSent?: boolean;
  responseTooLarge?: boolean;
}

/** No answer: the connection failed, or the answer was too large to read (`responseTooLarge`). `wasSent` is false when nothing reached the server. */
export class APIConnectionError extends APIError {
  /** Whether the request may have reached the server: false for a refused connection, an unknown host, a connect timeout or a TLS failure. */
  readonly wasSent: boolean;
  /** True when the answer passed the 16 MiB cap and was abandoned; such an error is never retried. */
  readonly responseTooLarge: boolean;

  constructor(message: string, init: APIConnectionErrorInit = {}) {
    super(message, init);
    this.wasSent = init.wasSent ?? true;
    this.responseTooLarge = init.responseTooLarge ?? false;
  }
}

/** The whole exchange passed its `timeout`. */
export class APIConnectionTimeoutError extends APIConnectionError {}

/** The caller's `signal` aborted the call: never retried. */
export class APIUserAbortError extends APIError {}

/** What an `UnexpectedResponseError` adds. */
export interface UnexpectedResponseErrorInit extends APIErrorInit {
  cfRay?: string | null;
  contentType?: string | null;
}

/** An answer that is not WatchTower15's: an edge or proxy page, a redirect (never followed), a 2xx without the success shape. */
export class UnexpectedResponseError extends APIError {
  /** The `CF-Ray` of an answer that came through Cloudflare. */
  readonly cfRay: string | null;
  readonly contentType: string | null;

  constructor(message: string, init: UnexpectedResponseErrorInit = {}) {
    super(message, init);
    this.cfRay = init.cfRay ?? null;
    this.contentType = init.contentType ?? null;
  }
}

/** 401, and an ingest 403: the credential is missing, wrong or revoked. */
export class AuthenticationError extends APIError {}

/** A `/v1` 403: the key is valid but may not do this. */
export class PermissionDeniedError extends APIError {}

export class NotFoundError extends APIError {}

/** 400, and 422 but a limit: the request is wrong. */
export class InvalidRequestError extends APIError {
  /** Field errors by field name, from the problem's `errors`. */
  get errors(): Record<string, unknown> {
    const errors = this.problem.errors;
    return typeof errors === 'object' && errors !== null && !Array.isArray(errors) ? (errors as Record<string, unknown>) : {};
  }
}

/** 422 `limit_reached` or `held_limit_reached`. */
export class LimitReachedError extends APIError {
  get limit(): number | null {
    return Number.isInteger(this.problem.limit) ? (this.problem.limit as number) : null;
  }

  get used(): number | null {
    return Number.isInteger(this.problem.used) ? (this.problem.used as number) : null;
  }
}

export class PaymentRequiredError extends APIError {}

/** 429. */
export class RateLimitError extends APIError {}

/** 429 `daily_limit_reached`: the day's quota is spent, so waiting does not help. */
export class DailyLimitError extends RateLimitError {}

/** The log ingest stop: the source's volume limit is reached until `resumesAt`. */
export class LogVolumeLimitError extends RateLimitError {
  /** Epoch milliseconds, the problem's `data.resumes_at` when it is an integer or a string of digits, else `null`; `toDate()` gives a `Date`. */
  get resumesAt(): EpochMillis | null {
    const data = this.problem.data;
    const at = typeof data === 'object' && data !== null ? (data as Record<string, unknown>).resumes_at : undefined;
    if (typeof at === 'number' && Number.isInteger(at)) return at;
    if (typeof at === 'string' && /^[0-9]+$/.test(at)) return Number(at);
    return null;
  }
}

export class PayloadTooLargeError extends APIError {}

/** 503. */
export class ServiceUnavailableError extends APIError {}

/** Any other 5xx. */
export class ServerError extends APIError {}

/** `scans.waitUntilFinished()` gave up: the scan was still running at `timeoutMs`. It carries the last poll's answer: its status and request id. */
export class WaiterTimeoutError extends WatchTower15Error {
  /** The scan as last read. */
  readonly scan: unknown;
  /** The HTTP status of the last poll, `null` when none was kept. */
  readonly status: number | null;
  readonly requestID: string | null;
  /** The last poll's answer. */
  readonly response: ResponseInfo | null;

  constructor(message: string, scan: unknown = null, response: ResponseInfo | null = null) {
    super(message);
    this.scan = scan;
    this.response = response;
    this.status = response?.status ?? null;
    this.requestID = response?.requestID ?? null;
  }
}
