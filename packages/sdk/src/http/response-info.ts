import type { EpochMillis } from '../api/types.js';

/** The rate limit the last answer stated (`X-RateLimit-*`). */
export interface RateLimitInfo {
  readonly limit: number | null;
  readonly remaining: number | null;
  /** When the window resets. */
  readonly resetAt: EpochMillis | null;
}

/** What `.withResponse()` returns beside the data, and what a thrown `APIError` carries as `response` (D14). */
export interface ResponseInfo {
  readonly status: number;
  readonly headers: Headers;
  /** The `X-Request-Id` of the answer. */
  readonly requestID: string | null;
  /** The operation id the call ran, or null for `request()`. */
  readonly operation: string | null;
  /** True when the answer was `Idempotent-Replayed: true`. */
  readonly replayed: boolean;
  readonly rateLimit: RateLimitInfo | null;
}

/** What the last answer said of its rate limit: `X-RateLimit-Limit`, `-Remaining` and `-Reset` (epoch seconds, kept as milliseconds). */
function rateLimitOf(headers: Headers): RateLimitInfo | null {
  const limit = headers.get('X-RateLimit-Limit');
  if (limit === null || limit.trim() === '' || Number.isNaN(Number(limit))) return null;
  const remaining = headers.get('X-RateLimit-Remaining');
  const reset = headers.get('X-RateLimit-Reset');
  return {
    limit: Math.trunc(Number(limit)),
    remaining: remaining !== null && remaining.trim() !== '' && !Number.isNaN(Number(remaining)) ? Math.trunc(Number(remaining)) : 0,
    resetAt: reset !== null && reset.trim() !== '' && !Number.isNaN(Number(reset)) ? Math.trunc(Number(reset)) * 1000 : null,
  };
}

/** The facts of an answer. */
export function responseInfoOf(status: number, headers: Headers, operation: string | null): ResponseInfo {
  const requestID = headers.get('X-Request-Id');
  return {
    status,
    headers,
    requestID: requestID !== null && requestID !== '' ? requestID : null,
    operation,
    replayed: (headers.get('Idempotent-Replayed') ?? '').toLowerCase() === 'true',
    rateLimit: rateLimitOf(headers),
  };
}
