import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { WatchTower15 } from '../src/client.js';
import { CLOCK_KEY } from '../src/core/clock.js';
import { CredentialFormat } from '../src/core/credentials.js';
import { AuthenticationError, ConfigurationError, InvalidPayloadError, InvalidRequestError } from '../src/core/errors.js';
import type { APIError } from '../src/core/errors.js';
import { apiKey, logsToken, metricsToken } from './helpers.js';
import { json, scripted } from './support.js';
import type { Recorded, Step } from './support.js';

const NOW = 1_700_000_000_000;
const DAY = 86_400_000;
const METRICS = metricsToken('a');

function make(
  steps: Step[],
  extra: { metricsToken?: string | (() => string | Promise<string>); time?: { now: number } } = {},
): {
  client: WatchTower15;
  calls: Recorded[];
  time: { now: number };
} {
  const script = scripted(steps);
  const time = extra.time ?? { now: NOW };
  const client = new WatchTower15({
    apiKey: apiKey('1'),
    metricsToken: extra.metricsToken ?? METRICS,
    logsToken: logsToken('c'),
    fetch: script.fetch,
    [CLOCK_KEY]: { now: (): number => time.now, sleep: (): Promise<void> => Promise.resolve() },
  });
  return { client, calls: script.calls, time };
}

const accepted = (points: number, id: string, extra: Record<string, unknown> = {}): Response =>
  json(
    200,
    { status: 'success', accepted: true, points, batch_id: `batch-${id}`, rejected: {}, ...extra },
    { 'X-Request-Id': `req-${id}` },
  );
const logsAccepted = (lines: number, id: string): Response =>
  json(200, { status: 'success', accepted: true, lines, batch_id: `batch-${id}` }, { 'X-Request-Id': `req-${id}` });

function body(call: Recorded | undefined): { points?: Record<string, unknown>[]; lines?: Record<string, unknown>[] } {
  return JSON.parse(gunzipSync(call?.bytes ?? new Uint8Array()).toString('utf8')) as {
    points?: Record<string, unknown>[];
    lines?: Record<string, unknown>[];
  };
}

const points = (n: number, extra: Record<string, unknown> = {}): Record<string, unknown>[] =>
  Array.from({ length: n }, (_v, i) => ({ metric: `m.${i}`, metric_type: 'count', value: 1, ...extra }));

describe('I1 chunks', () => {
  it('cuts 2,500 points into three chunks in order, gzipped without Content-Encoding, the result carrying the last answer', async () => {
    const { client, calls } = make([
      accepted(1000, '1'),
      accepted(1000, '2'),
      accepted(500, '3', { rejected: { too_old: 2, odd_reason: 1 } }),
    ]);
    const result = await client.ingest.metrics.push(points(2500));
    expect(calls).toHaveLength(3);
    expect(calls.map((c) => body(c).points?.length)).toEqual([1000, 1000, 500]);
    expect(body(calls[0]).points?.[0]?.metric).toBe('m.0');
    expect(body(calls[2]).points?.[0]?.metric).toBe('m.2000');
    expect(calls[0]?.url).toBe('https://api.watchtower15.com/api/metric-sources/ingest');
    expect(calls[0]?.headers['Content-Type']).toBe('application/json');
    expect(calls[0]?.headers['Content-Encoding']).toBeUndefined();
    expect(calls[0]?.headers.Authorization).toBe(`Bearer ${METRICS}`);
    expect(result).toMatchObject({ kind: 'metrics', accepted: true, count: 2500, sent: 2500, chunks: 3 });
    expect(result.batchIds).toEqual(['batch-1', 'batch-2', 'batch-3']);
    expect(result.response?.requestID).toBe('req-3');
    expect(result.rejected.too_old).toBe(2);
    expect(result.rejected.odd_reason).toBe(1);
    expect(result.rejected.over_metric_cap).toBe(0);
    expect(result.rejectedTotal()).toBe(3);
  });

  it('cuts a chunk at 1,000,000 bytes too, and refuses one item over the cap before anything is sent', async () => {
    const { client, calls } = make([accepted(1, '1')]);
    await expect(client.ingest.metrics.push([{ metric: 'x'.repeat(1_000_100), metric_type: 'count', value: 1 }])).rejects.toBeInstanceOf(
      InvalidPayloadError,
    );
    expect(calls).toHaveLength(0);
    const big = make([accepted(3, '1'), accepted(1, '2')]);
    const result = await big.client.ingest.metrics.push(
      Array.from({ length: 4 }, (_v, i) => ({ metric: `m${i}`, metric_type: 'count', value: 1, note: 'n'.repeat(330_000) })),
    );
    expect(result.chunks).toBe(2);
    expect(big.calls.map((c) => body(c).points?.length)).toEqual([3, 1]);
  });

  it('sends nothing for push([]) and answers an empty result with a null response; list() carries its response', async () => {
    const { client, calls } = make([
      json(
        200,
        {
          status: 'success',
          metrics: [{ uuid: 'u1', key: 'orders', type: 'count', status: 'approved' }],
          limits: { max_metrics: 50, used: 1 },
        },
        { 'X-Request-Id': 'req-l' },
      ),
    ]);
    const empty = await client.ingest.metrics.push([]);
    expect(empty).toMatchObject({ kind: 'metrics', accepted: false, count: 0, sent: 0, chunks: 0, response: null });
    expect((await client.ingest.logs.push([])).kind).toBe('logs');
    expect(calls).toHaveLength(0);
    const listing = await client.ingest.metrics.list();
    expect(calls[0]?.method).toBe('GET');
    expect(listing.metrics).toEqual([{ uuid: 'u1', key: 'orders', type: 'count', status: 'approved' }]);
    expect(listing.maxMetrics).toBe(50);
    expect(listing.used).toBe(1);
    expect(listing.response.requestID).toBe('req-l');
  });
});

describe('I2 keys', () => {
  it('keys a chunk of recent points with a per-call nonce, so two pushes differ', async () => {
    const { client } = make([accepted(1, '1'), accepted(1, '2')]);
    const a = await client.ingest.metrics.push(points(1, { recorded_at: NOW - DAY }));
    const b = await client.ingest.metrics.push(points(1, { recorded_at: NOW - DAY }));
    expect(a.idempotencyKeys[0]).toMatch(/^wt15node-[0-9a-f]{64}$/);
    expect(a.idempotencyKeys[0]).not.toBe(b.idempotencyKeys[0]);
  });

  it('keys a chunk holding a point older than 30 days by its content alone, so two pushes are one batch', async () => {
    const { client } = make([accepted(1, '1'), accepted(1, '2')]);
    const old = points(1, { recorded_at: NOW - 31 * DAY });
    const a = await client.ingest.metrics.push(old);
    const b = await client.ingest.metrics.push(old);
    expect(a.idempotencyKeys[0]).toBe(b.idempotencyKeys[0]);
    const other = await client.ingest.metrics.push(points(1, { recorded_at: NOW - 32 * DAY }));
    expect(other.idempotencyKeys[0]).not.toBe(a.idempotencyKeys[0]);
  });

  it('uses a caller key as given for one chunk and key/index for several; accepts 100 characters, refuses 101 and a space, nothing sent', async () => {
    const { client, calls } = make([accepted(1000, '1'), accepted(1000, '2'), accepted(500, '3'), accepted(1, '4'), accepted(1, '5')]);
    const three = await client.ingest.metrics.push(points(2500), { idempotencyKey: 'batch-7' });
    expect(three.idempotencyKeys).toEqual(['batch-7/0', 'batch-7/1', 'batch-7/2']);
    expect(calls.map((c) => c.headers['Idempotency-Key'])).toEqual(['batch-7/0', 'batch-7/1', 'batch-7/2']);
    const one = await client.ingest.metrics.push(points(1), { idempotencyKey: 'k'.repeat(100) });
    expect(one.idempotencyKeys).toEqual(['k'.repeat(100)]);
    const before = calls.length;
    await expect(client.ingest.metrics.push(points(1), { idempotencyKey: 'k'.repeat(101) })).rejects.toBeInstanceOf(InvalidPayloadError);
    await expect(client.ingest.metrics.push(points(1), { idempotencyKey: 'has space' })).rejects.toBeInstanceOf(InvalidPayloadError);
    await expect(client.ingest.logs.push([{ message: 'x' }], { idempotencyKey: 'has space' })).rejects.toBeInstanceOf(InvalidPayloadError);
    expect(calls).toHaveLength(before);
  });
});

describe('I3 refusals', () => {
  const refused = async (push: () => Promise<unknown>, text: RegExp, calls: Recorded[]): Promise<void> => {
    await expect(push()).rejects.toThrow(text);
    await expect(push()).rejects.toBeInstanceOf(InvalidPayloadError);
    expect(calls).toHaveLength(0);
  };

  it('refuses a point by metric with no metric_type, naming the index, and sends one by metric_uuid with none', async () => {
    const { client, calls } = make([accepted(1, '1')]);
    await refused(
      () =>
        client.ingest.metrics.push([
          { metric: 'a', metric_type: 'count', value: 1 },
          { metric: 'b', value: 1 },
        ]),
      /Point 1 needs `metric_type`/,
      calls,
    );
    await client.ingest.metrics.push([{ metric_uuid: '00000000-0000-4000-8000-000000000001', value: 1 }]);
    expect(calls).toHaveLength(1);
  });

  it('refuses a metric_type of gauge, sends a point with neither metric nor metric_uuid, refuses NaN and a lone surrogate', async () => {
    const { client, calls } = make([accepted(1, '1')]);
    await refused(() => client.ingest.metrics.push([{ metric: 'a', metric_type: 'gauge', value: 1 }]), /metric_type/, calls);
    await refused(
      () => client.ingest.metrics.push([{ metric: 'a', metric_type: 'count', value: Number.NaN }]),
      /Point 0 has a `value`/,
      calls,
    );
    await refused(
      () => client.ingest.metrics.push([{ metric: 'a', metric_type: 'count', value: Number.POSITIVE_INFINITY }]),
      /finite/,
      calls,
    );
    await refused(
      () => client.ingest.metrics.push([{ metric: 'bad\ud800name', metric_type: 'count', value: 1 }]),
      /Point 0 has a `metric`/,
      calls,
    );
    await client.ingest.metrics.push([{ metric_type: 'count', value: 1 }]);
    expect(calls).toHaveLength(1);
  });

  it('refuses a string for a point and null for a log line, naming the index, and makes a lone surrogate in a log line U+FFFD', async () => {
    const { client, calls } = make([logsAccepted(1, '1')]);
    await refused(() => client.ingest.metrics.push(['nope' as unknown as object]), /Point 0 must be an object/, calls);
    await refused(() => client.ingest.metrics.push([null as unknown as object]), /Point 0 must be an object/, calls);
    await refused(() => client.ingest.logs.push([{ message: 'ok' }, null as unknown as object]), /Line 1 must be an object/, calls);
    await refused(() => client.ingest.logs.push([{ message: '   ' }]), /Line 0 needs a `message`/, calls);
    await client.ingest.logs.push([{ message: 'bad \ud800 text', stream_name: 's\udc00' }]);
    expect(body(calls[0]).lines?.[0]).toEqual({ message: 'bad � text', stream_name: 's�' });
  });

  it('turns a Date into epoch ms for recorded_at and into RFC 3339 UTC with milliseconds for logged_at', async () => {
    const { client, calls } = make([accepted(1, '1'), logsAccepted(1, '2')]);
    await client.ingest.metrics.push([{ metric: 'a', metric_type: 'level', value: 2, recorded_at: new Date(1_700_000_000_123) }]);
    expect(body(calls[0]).points?.[0]?.recorded_at).toBe(1_700_000_000_123);
    await client.ingest.logs.push([{ message: 'm', logged_at: new Date(1_700_000_000_123) }, { message: 'n' }]);
    expect(body(calls[1]).lines?.[0]?.logged_at).toBe('2023-11-14T22:13:20.123Z');
    expect(body(calls[1]).lines?.[1]).toEqual({ message: 'n' });
  });
});

describe('I4 the cut', () => {
  it('cuts a 70,000-byte message at 65,536 bytes or fewer, on a character boundary', async () => {
    const { client, calls } = make([logsAccepted(1, '1')]);
    const message = `${'a'.repeat(65_535)}€${'b'.repeat(4_460)}`;
    expect(Buffer.byteLength(message)).toBeGreaterThan(70_000 - 100);
    await client.ingest.logs.push([{ message, raw_line: message }]);
    const sent = body(calls[0]).lines?.[0] as { message: string; raw_line: string };
    expect(Buffer.byteLength(sent.message)).toBeLessThanOrEqual(65_536);
    expect(sent.message).toBe('a'.repeat(65_535));
    expect(sent.message).not.toContain('�');
    expect(sent.raw_line).toBe(sent.message);
    const emoji = `${'a'.repeat(65_534)}😀tail`;
    await client.ingest.logs.push([{ message: emoji }]).catch(() => undefined);
  });
});

describe('I5 a failing chunk', () => {
  it('throws with partialResult holding the chunks before it, and leaves the chunks after it unsent', async () => {
    const { client, calls } = make([
      accepted(1000, '1'),
      json(422, { status: 'failure', message: 'bad batch', data: { code: 'invalid' } }),
      accepted(500, '3'),
    ]);
    const error = (await client.ingest.metrics.push(points(2500)).catch((e: unknown) => e)) as APIError;
    expect(error).toBeInstanceOf(InvalidRequestError);
    expect(calls).toHaveLength(2);
    const partial = error.partialResult;
    expect(partial).toMatchObject({ chunks: 1, sent: 1000, batchIds: ['batch-1'] });
    expect(partial?.response?.requestID).toBe('req-1');
    const first = make([json(422, { status: 'failure', message: 'bad', data: {} })]);
    const none = (await first.client.ingest.metrics.push(points(1)).catch((e: unknown) => e)) as APIError;
    expect(none.partialResult).toBeNull();
  });
});

describe('I6 the metrics token as a function', () => {
  it('refuses another credential kind and an empty value, naming it masked, nothing sent', async () => {
    let value = apiKey('9');
    const { client, calls } = make([accepted(1, '1')], { metricsToken: () => value });
    const swapped = (await client.ingest.metrics.push(points(1)).catch((e: unknown) => e)) as Error;
    expect(swapped).toBeInstanceOf(ConfigurationError);
    expect(swapped.message).toContain(CredentialFormat.mask(apiKey('9')));
    expect(swapped.message).not.toContain(apiKey('9'));
    value = '';
    await expect(client.ingest.metrics.push(points(1))).rejects.toBeInstanceOf(ConfigurationError);
    expect(calls).toHaveLength(0);
  });

  it('calls the function on the first push, not the second, on the third 301 s later and on the fifth after a 401, and serves list() from the memo', async () => {
    let calls = 0;
    const time = { now: NOW };
    const listing = json(200, { status: 'success', metrics: [], limits: {} });
    const m = make(
      [
        accepted(1, '1'),
        accepted(1, '2'),
        accepted(1, '3'),
        json(401, { status: 'failure', message: 'denied', data: {} }),
        accepted(1, '5'),
        listing,
      ],
      { metricsToken: () => ((calls += 1), METRICS), time },
    );
    await m.client.ingest.metrics.push(points(1));
    expect(calls).toBe(1);
    time.now = NOW + 10_000;
    await m.client.ingest.metrics.push(points(1));
    expect(calls).toBe(1);
    time.now = NOW + 301_000;
    await m.client.ingest.metrics.push(points(1));
    expect(calls).toBe(2);
    await expect(m.client.ingest.metrics.push(points(1))).rejects.toBeInstanceOf(AuthenticationError);
    expect(calls).toBe(2);
    await m.client.ingest.metrics.push(points(1));
    expect(calls).toBe(3);
    await m.client.ingest.metrics.list();
    expect(calls).toBe(3);
    expect(m.client.toJSON().metricsToken).toBe(CredentialFormat.mask(METRICS));
  });

  it("rejects with the function's own error when it throws, nothing sent", async () => {
    const boom = new Error('token service down');
    const { client, calls } = make([accepted(1, '1')], { metricsToken: () => Promise.reject(boom) });
    await expect(client.ingest.metrics.push(points(1))).rejects.toBe(boom);
    expect(calls).toHaveLength(0);
  });
});
