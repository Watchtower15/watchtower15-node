import type { Clock } from '../core/clock.js';
import { APIUserAbortError, ConfigurationError, RateLimitError } from '../core/errors.js';
import { HOUSE } from '../generated/house.js';
import type { ResponseInfo } from '../http/response-info.js';
import { checkRequestOptions } from '../core/options.js';
import { OPERATIONS } from '../generated/operations.js';
import type { OperationInfo } from '../generated/operations.js';
import { APIPromise } from '../http/api-promise.js';
import type { ApiResult } from '../http/api-promise.js';
import type { Sender } from '../http/sender.js';
import { Page, PagePromise } from './page.js';
import { encodeComponent, encodeQuery } from './query.js';
import type { OperationRunner } from './resource.js';
import type { RequestOptions, WriteRequestOptions } from './types.js';

/** What the runner needs of a client. */
export interface RunnerDeps {
  readonly sender: Sender;
  readonly apiUrl: string;
  readonly clock: Clock;
  /** The operation table; the generated one when absent (a test gives its own). */
  readonly operations?: Readonly<Record<string, OperationInfo>>;
}

const KEY = /^[\x21-\x7e]{1,255}$/;

function params(value: object | undefined): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new ConfigurationError('The `params` of a call must be an object.', 'params');
  }
  return { ...(value as Record<string, unknown>) };
}

function keyOf(options: RequestOptions | WriteRequestOptions | undefined): string | undefined {
  return options === undefined ? undefined : (options as { idempotencyKey?: string }).idempotencyKey;
}

/** A caller's `idempotencyKey`: 1 to 255 visible ASCII characters (RET-12 refuses one on a read, in `run()`). */
export function checkIdempotencyKey(value: unknown): string {
  if (typeof value !== 'string' || !KEY.test(value)) {
    throw new ConfigurationError('The request option `idempotencyKey` must be 1 to 255 visible ASCII characters.', 'idempotencyKey');
  }
  return value;
}

/**
 * Runs the generated operations (D9, D12, D13): the path filled from the positional ids (percent-encoded, an empty one refused), the params split into the
 * JSON body (every key but the table's query names, on an operation with a body) and the query (D9's encoding), every write (POST, PUT, DELETE) keyed with the caller's `idempotencyKey` or one
 * made for the call and kept across its retries, the policy as the table gives it, a 204 an empty success where the spec declares one.
 */
export class OperationsRunner implements OperationRunner {
  private readonly deps: RunnerDeps;

  constructor(deps: RunnerDeps) {
    this.deps = deps;
  }

  call<T>(
    operationId: string,
    pathIds: readonly string[],
    values: object | undefined,
    options: RequestOptions | WriteRequestOptions | undefined,
  ): APIPromise<T> {
    return new APIPromise<T>(async (): Promise<ApiResult<T>> => {
      const { info, result } = await this.send(operationId, pathIds, values, options);
      const data = info.shape === 'empty' ? undefined : result.data.data;
      return { data: data as T, response: result.response, raw: result.raw };
    });
  }

  page<T, M = unknown>(
    operationId: string,
    pathIds: readonly string[],
    values: object | undefined,
    options: RequestOptions | undefined,
  ): PagePromise<Page<T, M>> {
    return new PagePromise<Page<T, M>>(async (): Promise<ApiResult<Page<T, M>>> => {
      const { page, response, raw } = await this.fetchPage<T, M>(operationId, pathIds, values, options);
      return { data: page, response, raw };
    });
  }

  private async fetchPage<T, M>(
    operationId: string,
    pathIds: readonly string[],
    values: object | undefined,
    options: RequestOptions | undefined,
  ): Promise<{ page: Page<T, M>; response: ResponseInfo; raw: Response }> {
    const { result } = await this.send(operationId, pathIds, values, options);
    const body = result.data;
    const items = Array.isArray(body.data) ? (body.data as T[]) : [];
    const cursor = typeof body.next_cursor === 'string' && body.next_cursor !== '' ? body.next_cursor : null;
    const total = typeof body.total === 'number' && Number.isInteger(body.total) ? body.total : null;
    const page = new Page<T, M>({
      data: items,
      nextCursor: cursor,
      total,
      meta: (body.meta ?? null) as M,
      response: result.response,
      fetchNext: async (next: string): Promise<Page<T, M>> =>
        (await this.fetchPage<T, M>(operationId, pathIds, { ...params(values), cursor: next }, options)).page,
      pace: (): Promise<void> => this.pace(result.response, options, operationId),
    });
    return { page, response: result.response, raw: result.raw };
  }

  /**
   * D13's pacing, before the next page is fetched: when the last answer left no request (`X-RateLimit-Remaining` 0), wait for its reset if that is within the
   * call's `maxRetryWait` (60,000 ms by default), else throw `RateLimitError` without sending (a call that could only earn a 429).
   */
  private async pace(response: ResponseInfo, options: RequestOptions | undefined, operation: string): Promise<void> {
    const limit = response.rateLimit;
    if (limit === null || limit.remaining === null || limit.remaining > 0 || limit.resetAt === null) return;
    const wait = limit.resetAt - this.deps.clock.now();
    if (wait <= 0) return;
    const cap = options?.maxRetryWait ?? HOUSE.retry.max_retry_wait_s * 1000;
    if (wait <= cap) {
      try {
        await this.deps.clock.sleep(wait, options?.signal);
      } catch {
        throw new APIUserAbortError('WatchTower15 API: the request was aborted.', { operation });
      }
      return;
    }
    throw new RateLimitError(
      `The rate limit is spent for another ${Math.floor(wait / 1000)} seconds, longer than the ${Math.floor(cap / 1000)} the call waits; the next page was not requested.`,
      {
        status: 429,
        code: 'rate_limited',
        requestID: response.requestID,
        headers: response.headers,
        operation,
        retryAfter: Math.ceil(wait / 1000),
        response,
      },
    );
  }

  private async send(
    operationId: string,
    pathIds: readonly string[],
    values: object | undefined,
    options: RequestOptions | WriteRequestOptions | undefined,
  ): Promise<{ info: OperationInfo; result: Awaited<ReturnType<Sender['execute']>> }> {
    const info = (this.deps.operations ?? OPERATIONS)[operationId];
    if (info === undefined) {
      throw new ConfigurationError(`The operation ${operationId} is not in the operation table.`, 'operation');
    }
    checkRequestOptions(options);
    const write = info.method !== 'GET';
    const callerKey = keyOf(options);
    if (callerKey !== undefined) {
      if (!write) {
        throw new ConfigurationError(
          `The request option \`idempotencyKey\` is for a write, and ${operationId} is a read.`,
          'idempotencyKey',
        );
      }
      checkIdempotencyKey(callerKey);
    }

    let path = info.path;
    info.pathParams.forEach((name, index) => {
      const value = pathIds[index];
      if (typeof value !== 'string' || value === '') {
        throw new ConfigurationError(`The path argument \`${name}\` of ${operationId} must not be empty.`, name);
      }
      path = path.replace(`{${name}}`, encodeComponent(value));
    });

    const given = params(values);
    const bodyValues: Record<string, unknown> = {};
    const queryValues: Record<string, unknown> = {};
    const hasBody = info.bodyParams.length > 0;
    for (const [name, value] of Object.entries(given)) {
      // The query names the table lists go in the query; on an operation with a body every other key goes in the body, so a model read, changed and sent back
      // keeps every field it had, an unknown one included (D8, API 07's round trip); without a body the leftovers go in the query, as PHP's.
      if (hasBody && !info.queryParams.includes(name)) {
        if (value !== undefined) bodyValues[name] = value;
      } else {
        queryValues[name] = value;
      }
    }
    const headers: Record<string, string> = {};
    if (write) {
      headers['Idempotency-Key'] = callerKey ?? crypto.randomUUID();
    }
    let body: string | null = null;
    if (info.method !== 'GET' && info.method !== 'DELETE' && hasBody) {
      body = JSON.stringify(bodyValues);
      headers['Content-Type'] = 'application/json';
    }
    const query = encodeQuery(queryValues);
    const result = await this.deps.sender.execute({
      api: 'v1',
      credential: 'api',
      operation: operationId,
      method: info.method,
      url: `${this.deps.apiUrl}${path}${query === '' ? '' : `?${query}`}`,
      policy: info.method === 'GET' ? 'read' : info.retryPolicy,
      body,
      headers,
      ...(options === undefined ? {} : { options }),
      noContentIsSuccess: info.status === 204 && info.shape === 'empty',
    });
    return { info, result };
  }
}
