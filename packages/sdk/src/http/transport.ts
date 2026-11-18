import { APIConnectionError, APIConnectionTimeoutError, APIUserAbortError } from '../core/errors.js';

/** The most of an answer the SDK reads: past it the body is abandoned and the call fails with `responseTooLarge` (D4). */
export const MAX_RESPONSE_BYTES: number = 16 * 1024 * 1024;

/** One request as the SDK sends it. */
export interface WireRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: Uint8Array | string | null;
}

/** One answer, its body read whole (at most {@link MAX_RESPONSE_BYTES}). */
export interface WireResponse {
  readonly status: number;
  readonly statusText: string;
  readonly headers: Headers;
  readonly bytes: Uint8Array;
}

/** `cause.code` values that say nothing reached the server (D4). */
const NOT_SENT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT']);
const TLS = /^(ERR_TLS_|ERR_SSL_|CERT_|UNABLE_TO_|DEPTH_ZERO_|SELF_SIGNED_)/;

function codeOf(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null;
  const direct = (error as { code?: unknown }).code;
  const cause = (error as { cause?: unknown }).cause;
  const nested = typeof cause === 'object' && cause !== null ? (cause as { code?: unknown }).code : undefined;
  const code = typeof nested === 'string' ? nested : typeof direct === 'string' ? direct : null;
  return code;
}

function messageOf(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const cause = (error as { cause?: unknown }).cause;
    const inner = typeof cause === 'object' && cause !== null ? (cause as { message?: unknown }).message : undefined;
    const own = (error as { message?: unknown }).message;
    const text = typeof inner === 'string' && inner !== '' ? inner : typeof own === 'string' ? own : '';
    return text.slice(0, 200);
  }
  return '';
}

/** What a failed `fetch` becomes: a connection error holding the code and the message, never the caught object (a custom fetch's error may hold the request). */
function connectionFailure(error: unknown, operation: string): APIConnectionError {
  const code = codeOf(error);
  // `bad port`: fetch refuses the ports its specification blocks (9, 25, …) before it connects, so nothing was sent.
  const wasSent = !((code !== null && (NOT_SENT.has(code) || TLS.test(code))) || messageOf(error).includes('bad port'));
  const reason = `${code ?? 'connection failed'}${messageOf(error) !== '' ? `: ${messageOf(error)}` : ''}`;
  return new APIConnectionError(`WatchTower15 API: the request failed (${reason}).`, { operation, wasSent });
}

async function readBody(response: Response, operation: string): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (reader === undefined) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const chunk = (await reader.read()) as { done: boolean; value?: Uint8Array };
    if (chunk.done) break;
    const value = chunk.value ?? new Uint8Array(0);
    total += value.byteLength;
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new APIConnectionError(
        `WatchTower15 API: the answer is larger than ${MAX_RESPONSE_BYTES / (1024 * 1024)} MiB and was abandoned.`,
        {
          operation,
          wasSent: true,
          responseTooLarge: true,
        },
      );
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return bytes;
}

/**
 * Sends one request through `fetch` and reads the whole answer: `redirect: 'manual'` (a 3xx is never followed), one `timeout` over the exchange
 * (`AbortSignal.timeout()`), the caller's `signal` joined with it, the body read through its stream and abandoned past 16 MiB.
 *
 * @throws APIUserAbortError when `signal` aborted, APIConnectionTimeoutError when the timeout passed, APIConnectionError for any other failure
 */
export async function transmit(
  fetchFn: typeof fetch,
  request: WireRequest,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  operation: string,
): Promise<WireResponse> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const joined = signal === undefined ? timeout : AbortSignal.any([timeout, signal]);
  try {
    const response = await fetchFn(request.url, {
      method: request.method,
      headers: { ...request.headers },
      body: request.body ?? null,
      redirect: 'manual',
      signal: joined,
    });
    const bytes = await readBody(response, operation);
    return { status: response.status, statusText: response.statusText, headers: response.headers, bytes };
  } catch (error) {
    if (error instanceof APIConnectionError) throw error;
    if (signal?.aborted === true) {
      throw new APIUserAbortError('WatchTower15 API: the request was aborted.', { operation });
    }
    if (timeout.aborted) {
      throw new APIConnectionTimeoutError(`WatchTower15 API: the request timed out after ${timeoutMs} ms.`, { operation, wasSent: true });
    }
    throw connectionFailure(error, operation);
  }
}
