import { WatchTower15 } from '../client.js';
import { CLOCK_KEY } from '../core/clock.js';
import type { Clock } from '../core/clock.js';
import { crc32 } from '../core/crc32.js';
import { OPERATIONS } from '../generated/operations.js';
import { AssertionError } from './assertion.js';
import { MockFetch } from './mock-fetch.js';
import type { Answer, RecordedRequest } from './mock-fetch.js';

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

/** An API key of valid shape (`wt15ak_`, 64 hex, the CRC-32 checksum) that opens nothing: the fakes never reach a host. */
function placeholderApiKey(): string {
  const body = 'f'.repeat(64);
  let n = crc32(body);
  let encoded = '';
  while (n > 0) {
    encoded = (BASE62[n % 62] ?? '') + encoded;
    n = Math.floor(n / 62);
  }
  return `wt15ak_${body}${encoded.padStart(6, '0')}`;
}

/** A clock that reads the real time plus what the SDK would have waited, and waits for nothing: a fake never sleeps. */
function fakeClock(): Clock {
  let offset = 0;
  return {
    now: (): number => Date.now() + offset,
    sleep: (ms: number): Promise<void> => {
      offset += ms;
      return Promise.resolve();
    },
  };
}

/** One call the fake client saw: the operation it matched (`null` for an ingest call or `request()` of an unknown path), and the request. */
export interface FakeCall {
  readonly operation: string;
  readonly request: RecordedRequest;
}

const TEMPLATES = Object.entries(OPERATIONS).map(([id, info]) => ({
  id,
  method: info.method,
  pattern: new RegExp(`^${info.path.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\{[^}]+\}/g, '[^/?#]+')}$`),
}));

const INGEST: readonly { id: string; method: string; path: string }[] = [
  { id: 'metricSources.ingest', method: 'POST', path: '/api/metric-sources/ingest' },
  { id: 'metricSources.metricsList', method: 'GET', path: '/api/metric-sources/ingest' },
  { id: 'logSources.ingest', method: 'POST', path: '/api/log-sources/ingest' },
];

function operationOf(request: RecordedRequest): string {
  const url = new URL(request.url);
  const ingest = INGEST.find((i) => i.method === request.method && i.path === url.pathname);
  if (ingest !== undefined) return ingest.id;
  const path = url.pathname.replace(/^\/v1/, '');
  return TEMPLATES.find((t) => t.method === request.method && t.pattern.test(path))?.id ?? `${request.method} ${path}`;
}

/**
 * A `WatchTower15` for tests (D23): placeholder credentials of valid shape, `dangerouslyAllowBrowser` set (so it builds under jsdom), its own `MockFetch`, a
 * clock that never sleeps. Ingest pushes are answered with a synthetic accepted envelope; any other operation from `queue(operationId, answer)`, else the
 * call throws naming the operation.
 */
export class FakeClient extends WatchTower15 {
  readonly #mock: MockFetch;
  readonly #queues = new Map<string, Answer[]>();
  readonly #calls: FakeCall[] = [];

  constructor() {
    const holder: { answer?: (request: RecordedRequest) => Promise<Response> | Response } = {};
    const mock = new MockFetch((request) => holder.answer?.(request) ?? null);
    super({
      apiKey: placeholderApiKey(),
      metricsToken: `wt15ms_${'0'.repeat(64)}`,
      logsToken: `wt15ls_${'0'.repeat(64)}`,
      fetch: mock.fetch,
      dangerouslyAllowBrowser: true,
      [CLOCK_KEY]: fakeClock(),
    });
    this.#mock = mock;
    holder.answer = (request) => this.#answer(request);
  }

  #answer(request: RecordedRequest): Response | Promise<Response> {
    const operation = operationOf(request);
    this.#calls.push({ operation, request });
    const queued = this.#queues.get(operation)?.shift();
    if (queued !== undefined) return typeof queued === 'function' ? queued(request) : queued.clone();
    const body = request.body as { points?: unknown[]; lines?: unknown[] } | null;
    if (operation === 'metricSources.ingest') return MockFetch.metricsAccepted(body?.points?.length ?? 0);
    if (operation === 'logSources.ingest') return MockFetch.logsAccepted(body?.lines?.length ?? 0);
    if (operation === 'metricSources.metricsList')
      return MockFetch.json({ status: 'success', metrics: [], limits: { max_metrics: 0, used: 0 } });
    throw new Error(
      `FakeClient has no answer queued for ${operation}: queue one with queue('${operation}', MockFetch.envelope({ data: … })).`,
    );
  }

  /** Queues an answer for the next call of an operation (`public.servers.list`, `public.me.view`, …). */
  queue(operationId: string, answer: Answer): this {
    const list = this.#queues.get(operationId) ?? [];
    list.push(answer);
    this.#queues.set(operationId, list);
    return this;
  }

  /** Every call seen, in order. */
  calls(): readonly FakeCall[] {
    return [...this.#calls];
  }

  /** The `MockFetch` behind this client, for requests as a whole. */
  mockFetch(): MockFetch {
    return this.#mock;
  }

  /** Fails unless the operation was called (`times` times, when given, and `where` of its request, when given). */
  assertCalled(operationId: string, options: { times?: number; where?: (request: RecordedRequest) => boolean } = {}): void {
    const matching = this.#calls.filter((c) => c.operation === operationId && (options.where === undefined || options.where(c.request)));
    if (options.times !== undefined ? matching.length !== options.times : matching.length === 0) {
      throw new AssertionError(
        `Expected ${operationId} to be called${options.times !== undefined ? ` ${options.times} time(s)` : ''}, it was called ${matching.length} time(s); the calls were: ${this.#calls.map((c) => c.operation).join(', ') || 'none'}.`,
      );
    }
  }

  /** Fails if the client made any call, or if one named operation was called. */
  assertNotCalled(operationId?: string): void {
    const seen = operationId === undefined ? this.#calls : this.#calls.filter((c) => c.operation === operationId);
    if (seen.length > 0)
      throw new AssertionError(
        `Expected ${operationId ?? 'no call'} not to be made, ${seen.length} call(s) were: ${seen.map((c) => c.operation).join(', ')}.`,
      );
  }

  /** The metric points pushed, over every push. */
  pushedPoints(): readonly Record<string, unknown>[] {
    return this.#calls
      .filter((c) => c.operation === 'metricSources.ingest')
      .flatMap((c) => (c.request.body as { points?: Record<string, unknown>[] } | null)?.points ?? []);
  }

  /** The log lines pushed, over every push. */
  pushedLines(): readonly Record<string, unknown>[] {
    return this.#calls
      .filter((c) => c.operation === 'logSources.ingest')
      .flatMap((c) => (c.request.body as { lines?: Record<string, unknown>[] } | null)?.lines ?? []);
  }

  /** Fails unless a metrics push or a logs push was made. */
  assertPushed(): void {
    if (this.pushedPoints().length === 0 && this.pushedLines().length === 0)
      throw new AssertionError('Expected points or lines to be pushed, none were.');
  }

  /** Fails if a point or a line was pushed. */
  assertNothingPushed(): void {
    const n = this.pushedPoints().length + this.pushedLines().length;
    if (n > 0) throw new AssertionError(`Expected nothing to be pushed, ${n} point(s) and line(s) were.`);
  }
}
