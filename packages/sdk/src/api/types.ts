/** A point in time as the API writes it: whole milliseconds since 1970-01-01T00:00:00Z (the spec's `x-wt15-instant`, D8). */
export type EpochMillis = number;

/** A `Date` for an instant of the API: `toDate(server.booted_at)`. */
export function toDate(ms: EpochMillis): Date {
  return new Date(ms);
}

/** The options every call takes last (D9). Each is held to D6's bounds per call, else `ConfigurationError` before anything is sent. */
export interface RequestOptions {
  /** The whole request's time limit, in milliseconds: more than 0, at most 300000. */
  timeout?: number;
  /** How many times a failed request may be sent again: 0 to 10. */
  maxRetries?: number;
  /** The longest wait the SDK takes for a `Retry-After` or a rate limit's reset, in milliseconds: 0 or more. */
  maxRetryWait?: number;
  /** Cancels the call. */
  signal?: AbortSignal;
}

/** The options of a write (POST, PUT, DELETE): a read takes none of `idempotencyKey` (RET-12). */
export interface WriteRequestOptions extends RequestOptions {
  /** One to 255 visible ASCII characters sent as the `Idempotency-Key`; absent, a `crypto.randomUUID()` is made once per call and reused on every retry (D12). */
  idempotencyKey?: string;
}
