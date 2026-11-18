import {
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
} from '../core/errors.js';
import type { APIErrorInit } from '../core/errors.js';
import { ERROR_MAP } from '../generated/errorMap.js';
import type { ResponseInfo } from './response-info.js';

/** The two APIs the SDK talks to: the REST API under `/v1` and the ingest API. */
export type Api = 'ingest' | 'v1';

interface Row {
  readonly api: string;
  readonly status: number | string;
  readonly code: string | null;
  readonly kind: string;
}

const ROWS: readonly Row[] = ERROR_MAP.rows;

const CLASSES: Readonly<Record<string, new (message: string, init?: APIErrorInit) => APIError>> = {
  api: APIError,
  authentication: AuthenticationError,
  daily_limit: DailyLimitError,
  invalid_request: InvalidRequestError,
  limit_reached: LimitReachedError,
  log_volume_limit: LogVolumeLimitError,
  not_found: NotFoundError,
  payload_too_large: PayloadTooLargeError,
  payment_required: PaymentRequiredError,
  permission: PermissionDeniedError,
  rate_limit: RateLimitError,
  server: ServerError,
  service_unavailable: ServiceUnavailableError,
};

/** A decoded JSON object, or `null` for anything else (a list, a scalar, not JSON). */
export function decodeObject(text: string): Record<string, unknown> | null {
  if (text.trim() === '') return null;
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Whether a 2xx answer has the success shape of its API: `/v1`'s an object with `data`, ingest's an envelope whose `status` is `success`. */
export function isSuccess(status: number, body: Record<string, unknown> | null, api: Api): boolean {
  if (status < 200 || status > 299 || body === null) return false;
  return api === 'ingest' ? body.status === 'success' : 'data' in body;
}

/** The error code of a body: a problem's `code`, or an envelope's `data.code`. */
export function codeFrom(body: Record<string, unknown>): string | null {
  if (typeof body.code === 'string') return body.code;
  const data = body.data;
  if (typeof data === 'object' && data !== null && typeof (data as Record<string, unknown>).code === 'string') {
    return (data as Record<string, unknown>).code as string;
  }
  return null;
}

/** The row of SDK 02's table an answer falls under (read from the generated `errorMap.ts`): the exact status and code, else the status alone, else its class. */
export function kindFor(api: Api, status: number, code: string | null): string {
  const mine = ROWS.filter((r) => r.api === api);
  const exact = code === null ? undefined : mine.find((r) => r.status === status && r.code === code);
  if (exact !== undefined) return exact.kind;
  const generic = mine.find((r) => r.status === status && r.code === null);
  if (generic !== undefined) return generic.kind;
  const bucket = status >= 500 ? 'other_5xx' : status >= 300 && status <= 399 ? '3xx' : 'other_4xx';
  return mine.find((r) => r.status === bucket)?.kind ?? 'api';
}

/** Seconds from a `Retry-After` delta or HTTP date, or `null`. */
export function retryAfterSeconds(headers: Headers, nowMs: number): number | null {
  const value = (headers.get('Retry-After') ?? '').trim();
  if (value === '') return null;
  if (/^[0-9]+$/.test(value)) return Number(value);
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : Math.max(0, Math.round((at - nowMs) / 1000));
}

function locationHost(location: string): string | null {
  try {
    const host = new URL(location).hostname;
    return host === '' ? null : host;
  } catch {
    return null;
  }
}

/** What an answer that is not a success becomes: the class of D10's hierarchy, from SDK 02's table. */
export function mapFailure(
  status: number,
  headers: Headers,
  text: string,
  api: Api,
  operation: string,
  response: ResponseInfo,
  nowMs: number,
): APIError {
  const contentType = headers.get('Content-Type') ?? '';
  const cfRay = headers.get('CF-Ray') ?? '';
  const requestHeader = headers.get('X-Request-Id') ?? '';
  const retryAfter = retryAfterSeconds(headers, nowMs);
  const base: APIErrorInit = { status, headers, operation, response, retryAfter };

  if (status >= 300 && status <= 399) {
    const host = locationHost(headers.get('Location') ?? '');
    return new UnexpectedResponseError(`WatchTower15 API: redirect not followed (HTTP ${status}${host !== null ? `, to ${host}` : ''}).`, {
      ...base,
      cfRay: cfRay !== '' ? cfRay : null,
      contentType: contentType !== '' ? contentType : null,
    });
  }

  const body = decodeObject(text);
  const isProblem =
    body !== null &&
    (contentType.toLowerCase().includes('application/problem+json') || (typeof body.code === 'string' && Number.isInteger(body.status)));
  const isEnvelope = body !== null && body.status === 'failure';
  if (body === null || (!isProblem && !isEnvelope)) {
    const shown = contentType !== '' ? `, ${contentType.split(';')[0] ?? ''}` : '';
    return new UnexpectedResponseError(
      `WatchTower15 API: an edge or proxy answered, not WatchTower15 (HTTP ${status}${shown}${cfRay !== '' ? `, CF-Ray ${cfRay}` : ''}).`,
      {
        ...base,
        requestID: requestHeader !== '' ? requestHeader : null,
        cfRay: cfRay !== '' ? cfRay : null,
        contentType: contentType !== '' ? contentType : null,
      },
    );
  }

  const code = codeFrom(body);
  const detail = typeof body.detail === 'string' ? body.detail : typeof body.message === 'string' ? body.message : null;
  const requestID =
    typeof body.request_id === 'string' && body.request_id !== '' ? body.request_id : requestHeader !== '' ? requestHeader : null;
  const parts = [`HTTP ${status}`];
  if (code !== null) parts.push(code);
  if (requestID !== null) parts.push(`request ${requestID}`);
  const message = `WatchTower15 API: ${detail ?? 'the request failed'} (${parts.join(', ')})`;
  const Failure = CLASSES[kindFor(api, status, code)] ?? APIError;
  return new Failure(message, {
    ...base,
    response: requestID === null || requestID === response.requestID ? response : { ...response, requestID },
    code,
    detail,
    requestID,
    problem: body,
  });
}
