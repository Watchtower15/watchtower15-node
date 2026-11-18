import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  APIConnectionError,
  APIConnectionTimeoutError,
  APIUserAbortError,
  ConfigurationError,
  DailyLimitError,
  RateLimitError,
  ServerError,
  UnexpectedResponseError,
} from '../src/core/errors.js';
import { MAX_RESPONSE_BYTES } from '../src/http/transport.js';
import { WatchTower15 } from '../src/client.js';
import { systemClock } from '../src/core/clock.js';
import { silentLogger } from '../src/core/logger.js';
import { Sender } from '../src/http/sender.js';
import { fixture, json, networkError, problem, scripted } from './support.js';

const OK = (): Response => json(200, { data: { ok: true } });

describe('C7 retries per policy', () => {
  it('retries a read after 408, 502, 503 and 504 with full jitter inside the bound (seeded), logging each at info', async () => {
    for (const status of [408, 502, 503, 504]) {
      const f = fixture([problem(status, 'x'), OK()], { random: 0.5 });
      expect((await f.send({ operation: 'op.read' })).data).toEqual({ data: { ok: true } });
      expect(f.calls).toHaveLength(2);
      expect(f.sleeps).toEqual([250]);
      expect(f.logs[0]?.message).toContain(`HTTP ${status}`);
    }
    const f = fixture([problem(503, 'x'), problem(503, 'x'), OK()], { random: 0.999 });
    await f.send({ operation: 'op.read' });
    expect(f.sleeps).toEqual([500, 1000].map((cap) => Math.round(cap * 0.999)));
    const high = fixture([problem(503, 'x'), problem(503, 'x'), problem(503, 'x'), problem(503, 'x'), OK()], { random: 1, maxRetries: 4 });
    await high.send({ operation: 'op.read' });
    expect(Math.max(...high.sleeps)).toBeLessThanOrEqual(8000);
    expect(high.sleeps).toEqual([500, 1000, 2000, 4000]);
  });

  it('waits Retry-After on a 429, 60 s for an ingest 429 without one, and does not retry a daily limit or a log stop', async () => {
    const withHeader = fixture([problem(429, 'rate', {}, { 'Retry-After': '3' }), OK()]);
    await withHeader.send({ operation: 'op.read' });
    expect(withHeader.sleeps).toEqual([3000]);
    const ingest = fixture([json(429, { status: 'failure', message: 'slow', data: {} }), json(200, { status: 'success' })]);
    await ingest.send({ operation: 'op.ingest', api: 'ingest', credential: 'metrics', method: 'POST', policy: 'idempotent_write' });
    expect(ingest.sleeps).toEqual([60_000]);
    const daily = fixture([problem(429, 'daily_limit_reached'), OK()]);
    await expect(daily.send({ operation: 'op.read' })).rejects.toBeInstanceOf(DailyLimitError);
    expect(daily.calls).toHaveLength(1);
    const stop = fixture([json(429, { status: 'failure', message: 'stop', data: { code: 'log_volume_limit_reached' } }), OK()]);
    await expect(
      stop.send({ operation: 'op.logs', api: 'ingest', credential: 'logs', method: 'POST', policy: 'idempotent_write' }),
    ).rejects.toThrow(/stop/);
    expect(stop.calls).toHaveLength(1);
  });

  it('retries a 500 only on a keyed write, with the same key and bytes each time', async () => {
    const read = fixture([problem(500, 'boom'), OK()]);
    await expect(read.send({ operation: 'op.read' })).rejects.toBeInstanceOf(ServerError);
    expect(read.calls).toHaveLength(1);
    const keyed = fixture([problem(500, 'boom'), problem(500, 'boom'), OK()]);
    const result = await keyed.send({
      operation: 'op.write',
      method: 'POST',
      policy: 'idempotent_write',
      body: '{"a":1}',
      headers: { 'Idempotency-Key': 'key-1', 'Content-Type': 'application/json' },
    });
    expect(result.status).toBe(200);
    expect(keyed.calls).toHaveLength(3);
    expect(new Set(keyed.calls.map((c) => c.body))).toEqual(new Set(['{"a":1}']));
    expect(new Set(keyed.calls.map((c) => c.headers['Idempotency-Key']))).toEqual(new Set(['key-1']));
    const connectOnly = fixture([problem(503, 'down'), OK()]);
    await expect(connectOnly.send({ operation: 'op.write', method: 'POST', policy: 'connect_only' })).rejects.toThrow();
    expect(connectOnly.calls).toHaveLength(1);
  });

  it('retries a refused connection under every policy and a sent-and-lost one under read and idempotent_write only', async () => {
    for (const policy of ['read', 'idempotent_write', 'connect_only'] as const) {
      const f = fixture([networkError('ECONNREFUSED'), OK()]);
      await f.send({ operation: 'op', policy, method: policy === 'read' ? 'GET' : 'POST' });
      expect(f.calls).toHaveLength(2);
    }
    for (const [policy, calls] of [
      ['read', 2],
      ['idempotent_write', 2],
      ['connect_only', 1],
    ] as const) {
      const f = fixture([networkError('ECONNRESET'), OK()]);
      const outcome = await f.send({ operation: 'op', policy, method: policy === 'read' ? 'GET' : 'POST' }).catch((e: unknown) => e);
      expect(f.calls).toHaveLength(calls);
      if (calls === 1) {
        expect(outcome).toBeInstanceOf(APIConnectionError);
        expect((outcome as APIConnectionError).wasSent).toBe(true);
      }
    }
    for (const code of [
      'ENOTFOUND',
      'EAI_AGAIN',
      'UND_ERR_CONNECT_TIMEOUT',
      'ERR_TLS_CERT_ALTNAME_INVALID',
      'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    ]) {
      const f = fixture([networkError(code), networkError(code), networkError(code)]);
      const error = (await f
        .send({ operation: 'op', policy: 'connect_only', method: 'POST' })
        .catch((e: unknown) => e)) as APIConnectionError;
      expect(error.wasSent).toBe(false);
      expect(f.calls).toHaveLength(3);
    }
  });

  it('keeps the code and message of a failed fetch and never chains the caught object', async () => {
    const f = fixture([networkError('ECONNRESET', 'socket hang up')], { maxRetries: 0 });
    const error = (await f.send({ operation: 'op' }).catch((e: unknown) => e)) as APIConnectionError;
    expect(error.message).toContain('ECONNRESET');
    expect(error.message).toContain('socket hang up');
    expect(error.cause).toBeUndefined();
  });

  it('times out into APIConnectionTimeoutError, retried on a read and not on connect_only', async () => {
    const slow = (): Promise<Response> =>
      new Promise<Response>((_resolve, reject) => setTimeout(() => reject(new DOMException('slow', 'TimeoutError')), 5));
    const read = fixture([slow, OK()]);
    expect((await read.send({ operation: 'op', options: { timeout: 1 } })).status).toBe(200);
    expect(read.calls).toHaveLength(2);
    const write = fixture([slow, OK()]);
    const outcome = await write
      .send({ operation: 'op', method: 'POST', policy: 'connect_only', options: { timeout: 1 } })
      .catch((e: unknown) => e);
    expect(outcome).toBeInstanceOf(APIConnectionTimeoutError);
    expect((outcome as APIConnectionTimeoutError).wasSent).toBe(true);
    expect(write.calls).toHaveLength(1);
  });

  it('does not take a wait over maxRetryWait: the answer is thrown, nothing is slept', async () => {
    const f = fixture([problem(429, 'rate', {}, { 'Retry-After': '120' }), OK()]);
    const error = await f.send({ operation: 'op' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RateLimitError);
    expect(f.sleeps).toEqual([]);
    expect(f.calls).toHaveLength(1);
    const g = fixture([problem(429, 'rate', {}, { 'Retry-After': '120' }), OK()]);
    await g.send({ operation: 'op', options: { maxRetryWait: 120_000 } });
    expect(g.sleeps).toEqual([120_000]);
    const date = fixture([problem(429, 'rate', {}, { 'Retry-After': new Date(1_700_000_005_000).toUTCString() }), OK()]);
    await date.send({ operation: 'op' });
    expect(date.sleeps).toEqual([5000]);
  });

  it('never retries an abort', async () => {
    const controller = new AbortController();
    controller.abort();
    const f = fixture([OK()]);
    await expect(f.send({ operation: 'op', options: { signal: controller.signal } })).rejects.toBeInstanceOf(APIUserAbortError);
    expect(f.calls.length).toBeLessThanOrEqual(1);
    const during = new AbortController();
    const g = fixture([problem(503, 'down'), OK()]);
    const run = g.send({ operation: 'op', options: { signal: during.signal } });
    during.abort();
    await expect(run).rejects.toBeInstanceOf(APIUserAbortError);
  });

  it('refuses a bad per-call option before anything is sent', async () => {
    const f = fixture([OK()]);
    await expect(f.send({ operation: 'op', options: { timeout: 0 } })).rejects.toBeInstanceOf(ConfigurationError);
    await expect(f.send({ operation: 'op', options: { maxRetries: -1 } })).rejects.toBeInstanceOf(ConfigurationError);
    await expect(f.send({ operation: 'op', options: { maxRetryWait: -1 } })).rejects.toBeInstanceOf(ConfigurationError);
    expect(f.calls).toHaveLength(0);
  });

  it('refuses a call with no credential configured, nothing sent', async () => {
    const script = scripted([OK()]);
    const sender = new Sender({
      handle: new WatchTower15({}),
      fetch: script.fetch,
      logger: silentLogger,
      clock: systemClock,
      timeout: 1000,
      maxRetries: 0,
      userAgent: (): string => 'ua',
    });
    await expect(
      sender.execute({ api: 'v1', credential: 'api', operation: 'op.none', method: 'GET', url: 'https://x.example/v1/a', policy: 'read' }),
    ).rejects.toThrow(/No credential is configured for op.none/);
    expect(script.calls).toHaveLength(0);
  });
});

describe('C8 size and redirects', () => {
  it('abandons a body past 16 MiB: responseTooLarge, not retried even on a read', async () => {
    const big = (): Response => {
      let sent = 0;
      const chunk = new Uint8Array(1024 * 1024);
      const stream = new ReadableStream<Uint8Array>({
        pull(controller): void {
          if (sent > MAX_RESPONSE_BYTES / chunk.byteLength + 2) controller.close();
          else {
            controller.enqueue(chunk);
            sent += 1;
          }
        },
      });
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    const f = fixture([big, OK()]);
    const error = (await f.send({ operation: 'op.big' }).catch((e: unknown) => e)) as APIConnectionError;
    expect(error).toBeInstanceOf(APIConnectionError);
    expect(error.responseTooLarge).toBe(true);
    expect(f.calls).toHaveLength(1);
  });

  it('does not follow a 3xx and names only the Location host', async () => {
    const redirect = new Response(null, { status: 302, headers: { Location: 'https://evil.example.com/steal?token=SECRETVALUE#frag' } });
    const f = fixture([redirect], { maxRetries: 0 });
    const error = (await f.send({ operation: 'op.redir' }).catch((e: unknown) => e)) as UnexpectedResponseError;
    expect(error).toBeInstanceOf(UnexpectedResponseError);
    expect(error.status).toBe(302);
    expect(error.message).toContain('evil.example.com');
    expect(error.message).not.toContain('SECRETVALUE');
    expect(error.message).not.toContain('/steal');
    expect(f.calls).toHaveLength(1);
  });
});

describe('C3 (errors) no credential on an error', () => {
  it('holds none after a 401, and none after a custom fetch throws an error holding its request', async () => {
    const f = fixture([problem(401, 'unauthenticated')], { maxRetries: 0 });
    const denied = (await f.send({ operation: 'op.401' }).catch((e: unknown) => e)) as Error;
    const request = new Request('https://rest.example/v1/things', { headers: { Authorization: `Bearer ${f.keys.api}` } });
    const hostile = Object.assign(new Error('my fetch broke'), { request, cause: { request, code: 'ECONNRESET' } });
    const g = fixture([hostile], { maxRetries: 0 });
    const broken = (await g.send({ operation: 'op.hostile' }).catch((e: unknown) => e)) as Error;
    for (const [error, keys] of [
      [denied, f.keys],
      [broken, g.keys],
    ] as const) {
      const dump = [
        inspect(error, { depth: 10, showHidden: true }),
        JSON.stringify(error),
        JSON.stringify(Object.entries(error)),
        error.message,
        error.stack ?? '',
      ].join('\n');
      for (const secret of [keys.api, keys.metrics, keys.logs, keys.api.slice(7, 40)]) {
        expect(dump).not.toContain(secret);
      }
      expect(error.cause).toBeUndefined();
    }
    expect(broken).toBeInstanceOf(APIConnectionError);
  });
});
