import type { RequestOptions, WriteRequestOptions } from '../api/types.js';
import type { Clock } from '../core/clock.js';
import { ConfigurationError, APIUserAbortError, APIConnectionError, AuthenticationError } from '../core/errors.js';
import type { ClientLogger } from '../core/logger.js';
import { checkRequestOptions } from '../core/options.js';
import { forgetMetricsMemo, getFixedSecret, getMetricsToken } from '../core/secrets.js';
import type { SecretKind } from '../core/secrets.js';
import { HOUSE } from '../generated/house.js';
import { codeFrom, decodeObject, isSuccess, kindFor, mapFailure, retryAfterSeconds } from './error-mapper.js';
import type { Api } from './error-mapper.js';
import { responseInfoOf } from './response-info.js';
import type { ResponseInfo } from './response-info.js';
import { transmit } from './transport.js';
import type { WireRequest } from './transport.js';

/** How an operation is retried (the IR's `retry_policy`, carried in the operation table and never derived again, D11). */
export type RetryPolicy = 'connect_only' | 'idempotent_write' | 'read';

/** What the sender needs of a client. */
export interface SenderDeps {
  /** The client the credentials are kept under. */
  readonly handle: object;
  readonly fetch: typeof fetch | undefined;
  readonly logger: ClientLogger;
  readonly clock: Clock;
  /** The client's `timeout` and `maxRetries`, in milliseconds and attempts. */
  readonly timeout: number;
  readonly maxRetries: number;
  readonly userAgent: () => string;
  /** Called with each answer, before it is judged (the `Deprecation` notices of row 3.5). */
  readonly observe?: (operation: string, headers: Headers, response: ResponseInfo) => void;
  /** A source of numbers in [0, 1) for the backoff's jitter; `Math.random` when absent (a test seeds it). */
  readonly random?: () => number;
}

/** One call: the operation, where it goes, with which credential, under which policy. */
export interface SendSpec {
  readonly api: Api;
  readonly credential: SecretKind;
  readonly operation: string;
  readonly method: string;
  readonly url: string;
  readonly policy: RetryPolicy;
  readonly body?: Uint8Array | string | null;
  readonly headers?: Readonly<Record<string, string>>;
  readonly options?: RequestOptions | WriteRequestOptions;
  /** A `204 No Content` with an empty body is a success answering `{ data: null }`. */
  readonly noContentIsSuccess?: boolean;
}

/** What a call returned: the decoded body, the answer's facts, and a fresh unread `Response` of the same answer. */
export interface SendResult {
  readonly status: number;
  readonly data: Record<string, unknown>;
  readonly response: ResponseInfo;
  readonly raw: Response;
}

const RETRY = HOUSE.retry;
const NO_RETRY_KINDS = new Set(['daily_limit', 'log_volume_limit']);

/**
 * Runs one operation through the retries and the error mapper (D11, D4). It is the only place that sets `Authorization`; the credential is read from the
 * secrets store when the request is about to be sent, and no error, log record or `ResponseInfo` holds a request's headers or body.
 */
export class Sender {
  private readonly deps: SenderDeps;

  constructor(deps: SenderDeps) {
    this.deps = deps;
  }

  async execute(spec: SendSpec): Promise<SendResult> {
    const { clock, logger } = this.deps;
    const options = spec.options;
    checkRequestOptions(options);
    const timeout = options?.timeout ?? this.deps.timeout;
    const maxRetries = options?.maxRetries ?? this.deps.maxRetries;
    const maxWait = options?.maxRetryWait ?? RETRY.max_retry_wait_s * 1000;
    const signal = options?.signal;

    const token =
      spec.credential === 'metrics'
        ? await getMetricsToken(this.deps.handle, clock.now())
        : getFixedSecret(this.deps.handle, spec.credential);
    if (token === null) {
      throw new ConfigurationError(`No credential is configured for ${spec.operation === '' ? 'the request' : spec.operation}.`);
    }
    const request: WireRequest = {
      method: spec.method,
      url: spec.url,
      headers: { 'User-Agent': this.deps.userAgent(), Accept: 'application/json', Authorization: `Bearer ${token}`, ...spec.headers },
      body: spec.body ?? null,
    };
    const fetchFn = this.deps.fetch ?? globalThis.fetch;

    for (let attempt = 1; ; attempt += 1) {
      let wire;
      try {
        wire = await transmit(fetchFn, request, timeout, signal, spec.operation);
      } catch (error) {
        if (error instanceof APIConnectionError && attempt <= maxRetries && this.retryConnection(spec.policy, error)) {
          const wait = this.jitter(attempt);
          logger.info(`WatchTower15 retry of ${spec.operation} (connection: ${error.message}), attempt ${attempt}, waiting ${wait} ms.`, {
            operation: spec.operation,
            reason: 'connection',
            attempt,
            wait,
          });
          await this.pause(wait, signal, spec.operation);
          continue;
        }
        throw error;
      }

      const response = responseInfoOf(wire.status, wire.headers, spec.operation === '' ? null : spec.operation);
      this.deps.observe?.(spec.operation, wire.headers, response);
      const text = new TextDecoder().decode(wire.bytes);
      const raw = (): Response =>
        new Response(wire.status === 204 || wire.status === 205 || wire.status === 304 ? null : wire.bytes, {
          status: wire.status,
          headers: wire.headers,
        });

      if (spec.noContentIsSuccess === true && wire.status === 204 && wire.bytes.byteLength === 0) {
        return { status: wire.status, data: { data: null }, response, raw: raw() };
      }
      const body = decodeObject(text);
      if (isSuccess(wire.status, body, spec.api) && body !== null) {
        return { status: wire.status, data: body, response, raw: raw() };
      }

      const code = body === null ? null : codeFrom(body);
      if (attempt <= maxRetries && this.retryStatus(spec.policy, wire.status, spec.api, code)) {
        const retryAfter = retryAfterSeconds(wire.headers, clock.now());
        const wait =
          retryAfter !== null
            ? retryAfter * 1000
            : wire.status === 429 && spec.api === 'ingest'
              ? RETRY.ingest_429_wait_s * 1000
              : this.jitter(attempt);
        if (wait <= maxWait) {
          logger.info(`WatchTower15 retry of ${spec.operation} (HTTP ${wire.status}), attempt ${attempt}, waiting ${wait} ms.`, {
            operation: spec.operation,
            reason: `HTTP ${wire.status}`,
            attempt,
            wait,
          });
          await this.pause(wait, signal, spec.operation);
          continue;
        }
      }

      const failure = mapFailure(wire.status, wire.headers, text, spec.api, spec.operation, response, clock.now());
      if (failure instanceof AuthenticationError && spec.credential === 'metrics') {
        forgetMetricsMemo(this.deps.handle);
      }
      throw failure;
    }
  }

  private retryConnection(policy: RetryPolicy, error: APIConnectionError): boolean {
    if (error.responseTooLarge || error instanceof APIUserAbortError) return false;
    return policy === 'connect_only' ? !error.wasSent : true;
  }

  private retryStatus(policy: RetryPolicy, status: number, api: Api, code: string | null): boolean {
    if (policy === 'connect_only') return false;
    if (status === 408) return true;
    if (status === 429) return !NO_RETRY_KINDS.has(kindFor(api, status, code));
    if (status === 502 || status === 503 || status === 504) return true;
    return policy === 'idempotent_write' && status >= 500 && status <= 599;
  }

  /** Full jitter: random between 0 and the lower of the cap and the base doubled for each earlier attempt, in milliseconds. */
  private jitter(attempt: number): number {
    const random = this.deps.random ?? Math.random;
    return Math.round(Math.min(RETRY.backoff_cap_ms, RETRY.backoff_base_ms * 2 ** (attempt - 1)) * random());
  }

  private async pause(ms: number, signal: AbortSignal | undefined, operation: string): Promise<void> {
    try {
      await this.deps.clock.sleep(ms, signal);
    } catch {
      throw new APIUserAbortError('WatchTower15 API: the request was aborted.', { operation });
    }
  }
}
