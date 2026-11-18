import { WatchTower15 } from '../src/client.js';
import type { Clock } from '../src/core/clock.js';
import type { ClientLogger } from '../src/core/logger.js';
import { Sender } from '../src/http/sender.js';
import type { SendSpec } from '../src/http/sender.js';
import { apiKey, logsToken, metricsToken } from './helpers.js';

/** What a scripted fetch is told to answer: a `Response`, or an error to reject with. */
export type Step = Error | Response | (() => Promise<Response> | Response);

export interface Recorded {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
  /** The body as bytes, when it was sent as bytes (a gzipped ingest chunk). */
  bytes?: Uint8Array;
}

/** A fetch that answers from a script, in order, and records each request it was handed. */
export function scripted(steps: Step[]): { fetch: typeof fetch; calls: Recorded[] } {
  const calls: Recorded[] = [];
  let at = 0;
  const fake = (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    const headers: Record<string, string> = {};
    if (init?.headers !== undefined) {
      for (const [name, value] of Object.entries(init.headers as Record<string, string>)) headers[name] = value;
    }
    const body = init?.body;
    calls.push({
      url: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      method: init?.method ?? 'GET',
      headers,
      body: typeof body === 'string' ? body : body === null || body === undefined ? null : '<bytes>',
      ...(body instanceof Uint8Array ? { bytes: body } : {}),
    });
    const step = steps[Math.min(at, steps.length - 1)];
    at += 1;
    if (init?.signal?.aborted === true) return Promise.reject(init.signal.reason as Error);
    if (step === undefined) return Promise.reject(new Error('the script is empty'));
    if (step instanceof Error) return Promise.reject(step);
    return Promise.resolve(typeof step === 'function' ? step() : step.clone());
  };
  return { fetch: fake, calls };
}

export function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

export function problem(status: number, code: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ code, status, detail: `The ${code} detail.`, request_id: 'req-1', ...extra }), {
    status,
    headers: { 'Content-Type': 'application/problem+json', ...headers },
  });
}

/** An error as undici makes one: a `TypeError('fetch failed')` whose `cause` carries the code. */
export function networkError(code: string, message: string = code): Error {
  const error = new TypeError('fetch failed');
  (error as { cause?: unknown }).cause = Object.assign(new Error(message), { code });
  return error;
}

export interface Fixture {
  client: WatchTower15;
  sender: Sender;
  sleeps: number[];
  logs: { message: string; fields?: Record<string, unknown> }[];
  keys: { api: string; metrics: string; logs: string };
  send: (spec: Partial<SendSpec> & Pick<SendSpec, 'operation'>) => ReturnType<Sender['execute']>;
}

/** A client, a sender over a scripted fetch, a clock that records its waits and never sleeps, and a seeded jitter. */
export function fixture(
  steps: Step[],
  opts: { maxRetries?: number; random?: number; fetchRef?: { calls: Recorded[] } } = {},
): Fixture & { calls: Recorded[] } {
  const keys = { api: apiKey('1'), metrics: metricsToken('2'), logs: logsToken('3') };
  const client = new WatchTower15({ apiKey: keys.api, metricsToken: keys.metrics, logsToken: keys.logs });
  const script = scripted(steps);
  const sleeps: number[] = [];
  const logs: Fixture['logs'] = [];
  const clock: Clock = {
    now: (): number => 1_700_000_000_000,
    sleep: (ms: number, signal?: AbortSignal): Promise<void> => {
      if (signal?.aborted === true) return Promise.reject(signal.reason as Error);
      sleeps.push(ms);
      return Promise.resolve();
    },
  };
  const logger: ClientLogger = {
    debug: (): void => undefined,
    info: (message: string, fields?: Record<string, unknown>): void =>
      void logs.push({ message, ...(fields === undefined ? {} : { fields }) }),
    warn: (): void => undefined,
    error: (): void => undefined,
  };
  const sender = new Sender({
    handle: client,
    fetch: script.fetch,
    logger,
    clock,
    timeout: 5000,
    maxRetries: opts.maxRetries ?? 2,
    userAgent: (): string => 'watchtower15-node/test',
    random: (): number => opts.random ?? 0.5,
  });
  const send: Fixture['send'] = (spec) =>
    sender.execute({ api: 'v1', credential: 'api', method: 'GET', url: 'https://rest.example/v1/things', policy: 'read', ...spec });
  return { client, sender, sleeps, logs, keys, send, calls: script.calls };
}
