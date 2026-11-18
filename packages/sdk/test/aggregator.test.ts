import { gunzipSync } from 'node:zlib';
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { WatchTower15 } from '../src/client.js';
import { CLOCK_KEY } from '../src/core/clock.js';
import { CredentialFormat } from '../src/core/credentials.js';
import { Aggregator } from '../src/metrics/aggregator.js';
import type { AggregatorOptions } from '../src/metrics/aggregator.js';
import { sha256Hex } from '../src/ingest/utf8.js';
import { apiKey, metricsToken } from './helpers.js';
import { json, networkError, problem, scripted } from './support.js';
import type { Recorded, Step } from './support.js';

const MINUTE = 60_000;
const TOKEN = metricsToken('d');
/** Minute 10, second 5 of some hour: a bucket boundary to count from. */
const T0 = 10 * MINUTE + 5_000;

const ok = (n = 1): Response => json(200, { status: 'success', accepted: true, points: n, batch_id: 'b', rejected: {} });

function setup(
  steps: Step[],
  extra: Partial<AggregatorOptions> & { token?: string | (() => string | Promise<string>) } = {},
): { client: WatchTower15; agg: Aggregator; calls: Recorded[]; time: { now: number } } {
  const script = scripted(steps);
  const time = { now: T0 };
  const client = new WatchTower15({
    apiKey: apiKey('1'),
    metricsToken: extra.token ?? TOKEN,
    fetch: script.fetch,
    [CLOCK_KEY]: { now: (): number => time.now, sleep: (): Promise<void> => Promise.resolve() },
  });
  const { token: _token, ...rest } = extra;
  void _token;
  const agg = new Aggregator({ client, ...rest });
  return { client, agg, calls: script.calls, time };
}

function points(call: Recorded | undefined): { metric: string; value: number; recorded_at: number; metric_type: string }[] {
  return (
    JSON.parse(gunzipSync(call?.bytes ?? new Uint8Array()).toString('utf8')) as {
      points: { metric: string; value: number; recorded_at: number; metric_type: string }[];
    }
  ).points;
}

describe('M1 buckets and the grace', () => {
  it('closes a bucket only after its 5 s grace, one push per closed bucket, oldest first', async () => {
    const { agg, calls, time } = setup([ok(), ok(), ok()]);
    agg.increment('orders'); // minute 10
    time.now = 11 * MINUTE + 30_000;
    agg.increment('orders', 2); // minute 11
    agg.gauge('queue.depth', 7.5);
    time.now = 12 * MINUTE + 59_000;
    agg.increment('orders', 3); // minute 12
    time.now = 13 * MINUTE + 4_000; // second 4: bucket 12 still inside its grace
    const early = await agg.flush();
    expect(early).toMatchObject({ status: 'flushed', bucketsSent: 2, requests: 2, stopReason: null });
    expect(calls).toHaveLength(2);
    expect(points(calls[0])).toEqual([{ metric: 'orders', value: 1, recorded_at: 10 * MINUTE, metric_type: 'count' }]);
    expect(points(calls[1])).toEqual([
      { metric: 'orders', value: 2, recorded_at: 11 * MINUTE, metric_type: 'count' },
      { metric: 'queue.depth', value: 7.5, recorded_at: 11 * MINUTE, metric_type: 'level' },
    ]);
    time.now = 13 * MINUTE + 6_000; // second 6
    const later = await agg.flush();
    expect(later).toMatchObject({ bucketsSent: 1, requests: 1 });
    expect(points(calls[2])).toEqual([{ metric: 'orders', value: 3, recorded_at: 12 * MINUTE, metric_type: 'count' }]);
    expect(calls.map((c) => c.headers['Idempotency-Key'])).toHaveLength(3);
  });

  it('empties a bucket with nothing to send, and flushIfDue() flushes once a minute', async () => {
    const { agg, calls, time } = setup([ok(), ok()]);
    agg.increment('orders');
    time.now = 12 * MINUTE;
    const first = await agg.flushIfDue();
    expect(first).not.toBeNull();
    expect(first?.bucketsSent).toBe(1);
    expect(await agg.flushIfDue()).toBeNull();
    time.now = 13 * MINUTE;
    const next = await agg.flushIfDue();
    expect(next?.bucketsSent).toBe(0);
    expect(calls).toHaveLength(1);
  });
});

describe('M2 keys', () => {
  it('resends the same bucket after a lost answer under the same key', async () => {
    const { agg, calls, time } = setup([networkError('ECONNRESET'), ok()]);
    agg.increment('orders', 4);
    time.now = 12 * MINUTE;
    const lost = await agg.flush();
    expect(lost).toMatchObject({ bucketsSent: 0, stopReason: 'transport', errors: { transport: 1 } });
    const again = await agg.flush();
    expect(again).toMatchObject({ bucketsSent: 1, stopReason: null });
    expect(calls).toHaveLength(2);
    const key = calls[0]?.headers['Idempotency-Key'];
    expect(key).toMatch(/^wt15agg-[0-9a-f]{64}$/);
    expect(calls[1]?.headers['Idempotency-Key']).toBe(key);
    const material = `${await sha256Hex(TOKEN)}|${await sha256Hex(agg.instanceId)}|60|10|0|${await sha256Hex(JSON.stringify(points(calls[0])))}`;
    expect(key).toBe(`wt15agg-${await sha256Hex(material)}`);
  });

  it('keys the open bucket of a final flush with |o0, then |o1, and never repeats an earlier body key', async () => {
    const { agg, calls } = setup([ok(), ok(), ok()]);
    agg.increment('orders');
    await agg.flush({ final: true });
    agg.increment('orders');
    await agg.flush({ final: true });
    const base = `${await sha256Hex(TOKEN)}|${await sha256Hex(agg.instanceId)}|60|10|0|${await sha256Hex(JSON.stringify(points(calls[0])))}`;
    expect(calls[0]?.headers['Idempotency-Key']).toBe(`wt15agg-${await sha256Hex(`${base}|o0`)}`);
    expect(calls[1]?.headers['Idempotency-Key']).toBe(`wt15agg-${await sha256Hex(`${base}|o1`)}`);
    expect(calls[1]?.headers['Idempotency-Key']).not.toBe(calls[0]?.headers['Idempotency-Key']);
    expect(calls[0]?.headers['Idempotency-Key']).toMatch(/^wt15agg-[0-9a-f]{64}$/);
  });
});

describe('M3 SDK 03 status table', () => {
  const closed = async (
    steps: Step[],
    extra: Parameters<typeof setup>[1] = {},
  ): Promise<{ report: Awaited<ReturnType<Aggregator['flush']>>; ctx: ReturnType<typeof setup> }> => {
    const ctx = setup(steps, extra);
    ctx.agg.increment('orders');
    ctx.time.now = 12 * MINUTE;
    return { report: await ctx.agg.flush(), ctx };
  };

  it('stops with auth on a 401, keeping the bucket', async () => {
    const { report, ctx } = await closed([json(401, { status: 'failure', message: 'no', data: {} }), ok()]);
    expect(report).toMatchObject({ stopReason: 'auth', errors: { auth: 1 }, bucketsSent: 0 });
    expect(await ctx.agg.flush()).toMatchObject({ bucketsSent: 1, stopReason: null });
  });

  it('stops with config when the token function returns nothing, and with internal when it throws', async () => {
    const empty = await closed([ok()], { token: () => '' });
    expect(empty.report).toMatchObject({ stopReason: 'config', errors: { config: 1 } });
    expect(empty.ctx.calls).toHaveLength(0);
    const boom = await closed([ok()], { token: () => Promise.reject(new Error('down')) });
    expect(boom.report).toMatchObject({ stopReason: 'internal', errors: { internal: 1 } });
  });

  it('stops with redirect on a 3xx and transport on an edge page, a connection failure, a 429, a 500, a 503 and a 408', async () => {
    const redirect = await closed([new Response(null, { status: 302, headers: { Location: 'https://x.example/' } })]);
    expect(redirect.report).toMatchObject({ stopReason: 'redirect', errors: { redirect: 1 } });
    for (const step of [
      new Response('<html>', { status: 502, headers: { 'Content-Type': 'text/html' } }),
      networkError('ECONNRESET'),
      problem(429, 'rate'),
      problem(500, 'boom'),
      problem(503, 'down'),
      problem(408, 'slow'),
    ]) {
      const { report } = await closed([step]);
      expect(report).toMatchObject({ stopReason: 'transport', errors: { transport: 1 }, bucketsSent: 0 });
    }
  });

  it('drops a chunk the API rejects with a 4xx and goes on', async () => {
    const { report, ctx } = await closed([problem(422, 'invalid')]);
    expect(report).toMatchObject({ stopReason: null, chunksDropped: 1, errors: { dropped_rejected: 1 }, bucketsSent: 0 });
    expect(await ctx.agg.flush()).toMatchObject({ requests: 0 });
  });

  it('reports locked while a run is in flight, disabled when disabled, and max_requests past maxRequests, keeping the rest', async () => {
    let release: (r: Response) => void = () => undefined;
    let started: () => void = () => undefined;
    const requested = new Promise<void>((resolve) => (started = resolve));
    const hung = (): Promise<Response> =>
      new Promise<Response>((resolve) => {
        release = resolve;
        started();
      });
    const ctx = setup([hung, ok()]);
    ctx.agg.increment('orders');
    ctx.time.now = 12 * MINUTE;
    const first = ctx.agg.flush();
    await requested;
    expect((await ctx.agg.flush()).status).toBe('locked');
    release(ok());
    expect((await first).bucketsSent).toBe(1);
    const off = setup([ok()], { enabled: false });
    expect(await off.agg.flush()).toMatchObject({ status: 'disabled' });
    const many = setup([ok(), ok(), ok()], { maxRequests: 1 });
    many.agg.increment('a');
    many.time.now = 11 * MINUTE + 10_000;
    many.agg.increment('a');
    many.time.now = 13 * MINUTE;
    expect(await many.agg.flush()).toMatchObject({ requests: 1, stopReason: 'max_requests', bucketsSent: 1 });
    expect(await many.agg.flush()).toMatchObject({ requests: 1, stopReason: null, bucketsSent: 1 });
  });

  it('drops buckets older than maxBuckets (dropped_age), counts a count and a level of one key as a type_conflict, and adds the heartbeat', async () => {
    const old = setup([ok()], { maxBuckets: 2, heartbeat: 'app.alive' });
    old.agg.increment('orders');
    old.time.now = 20 * MINUTE;
    const report = await old.agg.flush();
    expect(report).toMatchObject({ bucketsDropped: 1, errors: { dropped_age: 1 }, heartbeatAdded: true });
    const conflict = setup([ok()]);
    conflict.agg.increment('k');
    conflict.agg.gauge('k', 3);
    conflict.time.now = 12 * MINUTE;
    const run = await conflict.agg.flush();
    expect(run.errors).toMatchObject({ type_conflict: 1 });
    expect(points(conflict.calls[0])).toEqual([{ metric: 'k', value: 1, recorded_at: 10 * MINUTE, metric_type: 'count' }]);
  });
});

describe('M4 never throws', () => {
  it('counts an invalid key, a negative count, a NaN level and a key outside the allow-list, storing and sending nothing', async () => {
    const { agg, calls, time } = setup([ok()], { allowList: { orders: 'count', depth: 'level' } });
    expect(() => {
      agg.increment('bad key!');
      agg.increment('orders', -1);
      agg.gauge('depth', Number.NaN);
      agg.increment('unlisted');
      agg.increment('depth');
      agg.gauge('orders', 1);
      agg.increment('orders', 0);
    }).not.toThrow();
    time.now = 12 * MINUTE;
    const report = await agg.flush();
    expect(report.errors).toEqual({ invalid_key: 1, negative_count: 1, invalid_value: 1, not_allowed: 3 });
    expect(calls).toHaveLength(0);
    expect(report.bucketsEmpty).toBeGreaterThanOrEqual(0);
  });

  it('with enabled: false stores and sends nothing, counts nothing', async () => {
    const { agg, calls, time } = setup([ok()], { enabled: false });
    agg.increment('orders');
    agg.gauge('d', 1);
    agg.increment('bad key');
    time.now = 12 * MINUTE;
    expect(agg.enabled).toBe(false);
    expect(await agg.flush()).toMatchObject({ status: 'disabled', errors: {} });
    expect(await agg.flushIfDue()).toMatchObject({ status: 'disabled' });
    expect(calls).toHaveLength(0);
  });
});

describe('M5 the token and the configuration', () => {
  it('forgets the token function memo after a 401, so the next flush calls it again', async () => {
    let calls = 0;
    const ctx = setup([json(401, { status: 'failure', message: 'no', data: {} }), ok()], {
      token: () => ((calls += 1), TOKEN),
    });
    ctx.agg.increment('orders');
    ctx.time.now = 12 * MINUTE;
    expect(await ctx.agg.flush()).toMatchObject({ stopReason: 'auth' });
    expect(calls).toBe(1);
    expect(await ctx.agg.flush()).toMatchObject({ bucketsSent: 1 });
    expect(calls).toBe(2);
  });

  it('refuses a bad allow-list key, a bad type and a bad heartbeat key into configProblems and the first report, the good entries working', async () => {
    const ctx = setup([ok()], { allowList: { 'bad key': 'count', odd: 'gauge' as never, good: 'count' }, heartbeat: '-bad' });
    expect(ctx.agg.configProblems).toHaveLength(3);
    expect(ctx.agg.configProblems[0]).toContain('bad key');
    expect(ctx.agg.configProblems[1]).toContain('odd');
    expect(ctx.agg.configProblems[2]).toContain('-bad');
    ctx.agg.increment('good', 2);
    ctx.time.now = 12 * MINUTE;
    const report = await ctx.agg.flush();
    expect(report.configProblems).toEqual(ctx.agg.configProblems);
    expect(report.bucketsSent).toBe(1);
    expect(report.heartbeatAdded).toBe(false);
    expect(points(ctx.calls[0])).toEqual([{ metric: 'good', value: 2, recorded_at: 10 * MINUTE, metric_type: 'count' }]);
  });

  it('shows no token, masked or not, when the aggregator is inspected after a flush', async () => {
    const ctx = setup([ok()]);
    ctx.agg.increment('orders');
    ctx.time.now = 12 * MINUTE;
    await ctx.agg.flush();
    const dump = [inspect(ctx.agg, { depth: 10, showHidden: true }), JSON.stringify(ctx.agg), JSON.stringify(Object.entries(ctx.agg))].join(
      '\n',
    );
    expect(dump).not.toContain(TOKEN);
    expect(dump).not.toContain(CredentialFormat.mask(TOKEN));
    expect(dump).not.toContain('wt15ms_');
  });
});
