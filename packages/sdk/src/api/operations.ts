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

const REQUEST_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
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
    throw new ConfigurationError(
      'The request option `idempotencyKey` (`idempotency_key`) must be 1 to 255 visible ASCII characters.',
      'idempotencyKey',
    );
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
  readonly clock: Clock;

  constructor(deps: RunnerDeps) {
    this.deps = deps;
    this.clock = deps.clock;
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

  /**
   * `request()` (D15): an operation newer than the installed SDK, through the same auth, retries and errors. `path` is relative to `/v1`, its `{name}`
   * placeholders filled from `params` (percent-encoded; the key is then taken out); the rest of a GET's or a DELETE's `params` goes in the query, of a
   * POST's, PUT's or PATCH's, when any remain, in the JSON body. A POST, PUT or DELETE is keyed (the caller's `idempotencyKey`, or one made for the call and
   * kept across its retries) and retried as an idempotent write; a GET is a read; a PATCH is never keyed and retried only when nothing was sent. A 204 is a
   * success for any method, answered `{ data: null }`. Returns the decoded envelope.
   */
  request(
    method: string,
    path: string,
    values: object | undefined,
    options: RequestOptions | WriteRequestOptions | undefined,
  ): APIPromise<Record<string, unknown>> {
    return new APIPromise<Record<string, unknown>>(async (): Promise<ApiResult<Record<string, unknown>>> => {
      if (!REQUEST_METHODS.includes(method)) {
        throw new ConfigurationError(`The \`method\` must be GET, POST, PUT, PATCH or DELETE, not '${method}'.`, 'method');
      }
      // eslint-disable-next-line no-control-regex -- a control character in a path is refused
      if (typeof path !== 'string' || !path.startsWith('/') || /(:\/\/|\.\.|\?|#|%2e|%2f|[\x00-\x1f\x7f])/i.test(path)) {
        throw new ConfigurationError(
          'The `path` must start with `/` and hold no `://`, `..`, `?`, `#`, `%2e`, `%2f` or control character.',
          'path',
        );
      }
      checkRequestOptions(options);
      const callerKey = keyOf(options);
      if (callerKey !== undefined) {
        if (method === 'GET' || method === 'PATCH') {
          throw new ConfigurationError(
            `The request option \`idempotencyKey\` (\`idempotency_key\`) is refused on a ${method}.`,
            'idempotencyKey',
          );
        }
        checkIdempotencyKey(callerKey);
      }
      const rest = params(values);
      const filled = path.replace(/\{([A-Za-z0-9_]+)\}/g, (_whole, name: string) => {
        const value = rest[name];
        if (!(typeof value === 'string' && value !== '') && !(typeof value === 'number' && Number.isFinite(value))) {
          throw new ConfigurationError(`The placeholder \`{${name}}\` of the path has no value in \`params\`.`, name);
        }
        delete rest[name];
        return encodeComponent(String(value));
      });
      const keyed = method === 'POST' || method === 'PUT' || method === 'DELETE';
      const headers: Record<string, string> = {};
      if (keyed) headers['Idempotency-Key'] = callerKey ?? crypto.randomUUID();
      let query = '';
      let body: string | null = null;
      if (method === 'GET' || method === 'DELETE') {
        query = encodeQuery(rest);
      } else if (Object.keys(rest).length > 0) {
        body = JSON.stringify(rest);
        headers['Content-Type'] = 'application/json';
      }
      const result = await this.deps.sender.execute({
        api: 'v1',
        credential: 'api',
        operation: '',
        method,
        url: `${this.deps.apiUrl}${filled}${query === '' ? '' : `?${query}`}`,
        policy: method === 'GET' ? 'read' : keyed ? 'idempotent_write' : 'connect_only',
        body,
        headers,
        ...(options === undefined ? {} : { options }),
        noContentIsSuccess: true,
      });
      return { data: result.data, response: result.response, raw: result.raw };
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
    // Plan WT15-API-00031 D8: a page list answers `current_page`, `per_page`, `last_page` (the next page is asked for by `page`); a time list answers
    // `next_cursor` (sent back as `cursor`). Whichever the answer carries is followed.
    const cursor = typeof body.next_cursor === 'string' && body.next_cursor !== '' ? body.next_cursor : null;
    const integer = (value: unknown): number | null => (typeof value === 'number' && Number.isInteger(value) ? value : null);
    const page = new Page<T, M>({
      data: items,
      nextCursor: cursor,
      currentPage: integer(body.current_page),
      perPage: integer(body.per_page),
      lastPage: integer(body.last_page),
      total: integer(body.total),
      meta: (body.meta ?? null) as M,
      response: result.response,
      fetchNext: async (next: string | number): Promise<Page<T, M>> => {
        const again = typeof next === 'number' ? { ...params(values), page: next } : { ...params(values), cursor: next };
        return (await this.fetchPage<T, M>(operationId, pathIds, again, options)).page;
      },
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
          `The request option \`idempotencyKey\` (\`idempotency_key\`) is for a write, and ${operationId} is a read.`,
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
