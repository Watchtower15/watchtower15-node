import { maskedAuthorization } from './mask.js';

/** One request a `MockFetch` was handed: the `Authorization` masked, a JSON body decoded (a gzipped ingest body too). */
export interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
}

/** What answers a request: a `Response`, or a function of the recorded request returning one. */
export type Answer = Response | ((request: RecordedRequest) => Promise<Response> | Response);

async function gunzip(bytes: Uint8Array): Promise<string> {
  const stream = new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).text();
}

async function decode(body: unknown): Promise<unknown> {
  try {
    if (typeof body === 'string') return JSON.parse(body) as unknown;
    if (body instanceof Uint8Array) {
      const gzipped = body.length > 2 && body[0] === 0x1f && body[1] === 0x8b;
      return JSON.parse(gzipped ? await gunzip(body) : new TextDecoder().decode(body)) as unknown;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * A `fetch` for tests (D23): answers from a queue (`append()`), records every request with its `Authorization` masked and its body decoded, and can build the
 * common answers (`json()`, `problem()`, `envelope()`, `metricsAccepted()`, `logsAccepted()`).
 */
export class MockFetch {
  readonly #queue: Answer[] = [];
  readonly #recorded: RecordedRequest[] = [];
  readonly #fallback: ((request: RecordedRequest) => Promise<Response> | Response | null) | null;

  constructor(fallback: ((request: RecordedRequest) => Promise<Response> | Response | null) | null = null) {
    this.#fallback = fallback;
  }

  /** The `fetch` to hand to a client. */
  readonly fetch: typeof fetch = async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries((init?.headers ?? {}) as Record<string, string>)) {
      headers[name] = name.toLowerCase() === 'authorization' ? maskedAuthorization(value) : value;
    }
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const request: RecordedRequest = { method: init?.method ?? 'GET', url, headers, body: await decode(init?.body) };
    this.#recorded.push(request);
    const next = this.#queue.shift();
    if (next !== undefined) return typeof next === 'function' ? next(request) : next.clone();
    const fallback = await this.#fallback?.(request);
    if (fallback !== null && fallback !== undefined) return fallback;
    throw new Error(`MockFetch has no answer queued for ${request.method} ${request.url}`);
  };

  /** Queues an answer for the next request. */
  append(answer: Answer): this {
    this.#queue.push(answer);
    return this;
  }

  /** The requests seen so far, in order. */
  requests(): readonly RecordedRequest[] {
    return [...this.#recorded];
  }

  static json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
  }

  /** An `application/problem+json` answer. */
  static problem(status: number, code: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}): Response {
    return new Response(JSON.stringify({ code, status, detail: `The ${code} detail.`, ...extra }), {
      status,
      headers: { 'Content-Type': 'application/problem+json', ...headers },
    });
  }

  /** A `/v1` success: `{ data, ...rest }`. */
  static envelope(body: { data: unknown } & Record<string, unknown>, status = 200, headers: Record<string, string> = {}): Response {
    return MockFetch.json(body, status, headers);
  }

  /** The ingest answer of an accepted metrics push of `points` points. */
  static metricsAccepted(points = 1): Response {
    return MockFetch.json({ status: 'success', accepted: true, points, batch_id: 'fake-batch', rejected: {} });
  }

  /** The ingest answer of an accepted logs push of `lines` lines. */
  static logsAccepted(lines = 1): Response {
    return MockFetch.json({ status: 'success', accepted: true, lines, batch_id: 'fake-batch' });
  }
}
