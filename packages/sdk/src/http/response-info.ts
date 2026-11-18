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
