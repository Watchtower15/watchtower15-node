import { describe, expect, it } from 'vitest';
import {
  APIConnectionError,
  APIError,
  AuthenticationError,
  DailyLimitError,
  InvalidRequestError,
  LimitReachedError,
  LogVolumeLimitError,
  NotFoundError,
  PayloadTooLargeError,
  PaymentRequiredError,
  PermissionDeniedError,
  RateLimitError,
  ServerError,
  ServiceUnavailableError,
  UnexpectedResponseError,
  WatchTower15Error,
} from '../src/core/errors.js';
import { ERROR_MAP } from '../src/generated/errorMap.js';
import { fixture, json, networkError, problem } from './support.js';

type Ctor = new (...args: never[]) => APIError;
const CLASS_OF_KIND: Record<string, Ctor> = {
  unexpected_response: UnexpectedResponseError,
  invalid_request: InvalidRequestError,
  authentication: AuthenticationError,
  payment_required: PaymentRequiredError,
  permission: PermissionDeniedError,
  not_found: NotFoundError,
  payload_too_large: PayloadTooLargeError,
  limit_reached: LimitReachedError,
  daily_limit: DailyLimitError,
  rate_limit: RateLimitError,
  log_volume_limit: LogVolumeLimitError,
  service_unavailable: ServiceUnavailableError,
  server: ServerError,
  api: APIError,
  connection: APIConnectionError,
};

/** The answer SDK 02's table row describes, on its API. */
function answerFor(api: string, status: number | string, code: string | null): Response | Error {
  const detail = `The ${code ?? 'plain'} detail.`;
  if (status === 'no_answer') return networkError('ECONNRESET');
  if (status === 'not_json')
    return new Response('<html>Bad gateway</html>', { status: 502, headers: { 'Content-Type': 'text/html', 'CF-Ray': 'ray-1' } });
  if (status === '3xx') return new Response(null, { status: 302, headers: { Location: 'https://elsewhere.example/x' } });
  const n = status === 'other_4xx' ? 418 : status === 'other_5xx' ? 500 : (status as number);
  if (api === 'ingest')
    return json(n, { status: 'failure', message: detail, data: code === null ? {} : { code } }, { 'X-Request-Id': 'req-h' });
  return problem(n, code ?? 'some_code', {}, {});
}

describe('C6 the mapping of SDK 02', () => {
  for (const row of ERROR_MAP.rows) {
    it(`${row.api} ${String(row.status)} ${row.code ?? '-'} is ${row.kind}`, async () => {
      const f = fixture([answerFor(row.api, row.status, row.code)], { maxRetries: 0 });
      const error = await f
        .send({ operation: 'op.test', api: row.api, credential: row.api === 'ingest' ? 'metrics' : 'api' })
        .catch((e: unknown) => e);
      const Expected = CLASS_OF_KIND[row.kind];
      expect(Expected, `a class for ${row.kind}`).toBeDefined();
      expect(error).toBeInstanceOf(Expected);
      expect(error).toBeInstanceOf(WatchTower15Error);
      const failure = error as APIError;
      if (row.status === 'no_answer') {
        expect(failure.status).toBeNull();
        expect(failure.response).toBeNull();
      } else if (typeof row.status === 'number') {
        expect(failure.status).toBe(row.status);
        expect(failure.response?.status).toBe(row.status);
      }
      if (row.code !== null) expect(failure.code).toBe(row.code);
      expect(failure.operation).toBe('op.test');
      if (failure.constructor === APIError) expect(failure.constructor.name).toBe('APIError');
    });
  }

  it('maps an HTML 502 from an edge to UnexpectedResponseError with the status, cfRay and contentType', async () => {
    const f = fixture(
      [
        new Response('<html>Bad gateway</html>', {
          status: 502,
          headers: { 'Content-Type': 'text/html; charset=utf-8', 'CF-Ray': 'abc123-LHR' },
        }),
      ],
      { maxRetries: 0 },
    );
    const error = (await f.send({ operation: 'op.edge', policy: 'connect_only' }).catch((e: unknown) => e)) as UnexpectedResponseError;
    expect(error).toBeInstanceOf(UnexpectedResponseError);
    expect(error.status).toBe(502);
    expect(error.cfRay).toBe('abc123-LHR');
    expect(error.contentType).toBe('text/html; charset=utf-8');
    expect(error.message).toContain('an edge or proxy answered');
    expect(error.message).toContain('CF-Ray abc123-LHR');
  });

  it('carries status, code, detail, requestID, the answer headers, the problem, retryAfter and the response on a problem', async () => {
    const f = fixture(
      [
        problem(
          422,
          'limit_reached',
          { limit: 10, used: 10, errors: { name: ['taken'] } },
          { 'Retry-After': '7', 'X-RateLimit-Limit': '100', 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': '1700000100' },
        ),
      ],
      { maxRetries: 0 },
    );
    const error = (await f.send({ operation: 'op.limit' }).catch((e: unknown) => e)) as LimitReachedError;
    expect(error).toBeInstanceOf(LimitReachedError);
    expect(error.status).toBe(422);
    expect(error.code).toBe('limit_reached');
    expect(error.detail).toBe('The limit_reached detail.');
    expect(error.requestID).toBe('req-1');
    expect(error.headers?.get('retry-after')).toBe('7');
    expect(error.retryAfter).toBe(7);
    expect(error.limit).toBe(10);
    expect(error.used).toBe(10);
    expect(error.problem.errors).toEqual({ name: ['taken'] });
    expect(error.response?.rateLimit).toEqual({ limit: 100, remaining: 0, resetAt: 1_700_000_100_000 });
    expect(error.message).toBe('WatchTower15 API: The limit_reached detail. (HTTP 422, limit_reached, request req-1)');
  });

  it('reads a log volume stop resumesAt as epoch milliseconds from an integer or a string of digits, else null', async () => {
    for (const [value, expected] of [
      [1_700_000_999_000, 1_700_000_999_000],
      ['1700000999000', 1_700_000_999_000],
      ['soon', null],
      [1.5, null],
    ] as const) {
      const f = fixture(
        [json(429, { status: 'failure', message: 'stop', data: { code: 'log_volume_limit_reached', resumes_at: value } })],
        { maxRetries: 0 },
      );
      const error = (await f
        .send({ operation: 'op.logs', api: 'ingest', credential: 'logs' })
        .catch((e: unknown) => e)) as LogVolumeLimitError;
      expect(error).toBeInstanceOf(LogVolumeLimitError);
      expect(error.resumesAt).toBe(expected);
    }
  });

  it('reads InvalidRequestError.errors as an object, empty when the problem has none', async () => {
    const withErrors = (await fixture([problem(422, 'invalid', { errors: { a: ['x'] } })], { maxRetries: 0 })
      .send({ operation: 'op' })
      .catch((e: unknown) => e)) as InvalidRequestError;
    expect(withErrors.errors).toEqual({ a: ['x'] });
    const without = (await fixture([problem(400, 'bad')], { maxRetries: 0 })
      .send({ operation: 'op' })
      .catch((e: unknown) => e)) as InvalidRequestError;
    expect(without.errors).toEqual({});
  });
});
