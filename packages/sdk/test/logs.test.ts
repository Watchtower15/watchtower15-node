import { gunzipSync } from 'node:zlib';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WatchTower15 } from '../src/client.js';
import { CLOCK_KEY } from '../src/core/clock.js';
import { ConfigurationError } from '../src/core/errors.js';
import { resetLogBreakers } from '../src/logs/breaker.js';
import { Logger } from '../src/logs/logger.js';
import { LogShipper } from '../src/logs/ship.js';
import type { LogShipperOptions } from '../src/logs/ship.js';
import { apiKey } from './helpers.js';
import { json, networkError, problem, scripted } from './support.js';
import type { Recorded, Step } from './support.js';

const T0 = 1_700_000_000_000;
let seed = 0;

const accepted = (n = 1): Response => json(200, { status: 'success', accepted: true, lines: n, batch_id: 'b' });
const failure = (status: number, code: string | null, headers: Record<string, string> = {}, data: Record<string, unknown> = {}): Response =>
  json(status, { status: 'failure', message: `failure ${status}`, data: { ...(code === null ? {} : { code }), ...data } }, headers);

interface Rig {
  client: WatchTower15;
  calls: Recorded[];
  time: { now: number };
  reports: { message: string; fields?: Record<string, unknown> }[];
  options: LogShipperOptions;
}

function rig(steps: Step[], extra: { token?: string | null } = {}): Rig {
  const script = scripted(steps);
  const time = { now: T0 };
  seed += 1;
  const client = new WatchTower15({
    apiKey: apiKey('1'),
    ...(extra.token === null ? {} : { logsToken: extra.token ?? `wt15ls_${seed.toString(16).padStart(64, '0')}` }),
    fetch: script.fetch,
    [CLOCK_KEY]: { now: (): number => time.now, sleep: (): Promise<void> => Promise.resolve() },
  });
  const reports: Rig['reports'] = [];
  const selfLogger = {
    debug: (): void => undefined,
    info: (): void => undefined,
    error: (): void => undefined,
    warn: (message: string, fields?: Record<string, unknown>): void =>
      void reports.push({ message, ...(fields === undefined ? {} : { fields }) }),
  };
  return { client, calls: script.calls, time, reports, options: { client, flushIntervalMs: false, selfLogger } };
}

function sent(call: Recorded | undefined): { lines: Record<string, unknown>[] } {
  return JSON.parse(gunzipSync(call?.bytes ?? new Uint8Array()).toString('utf8')) as { lines: Record<string, unknown>[] };
}

beforeEach(() => {
  resetLogBreakers();
});

describe('L1 the failure table and the breaker', () => {
  it('ships a batch with no caller key, the timeout, one retry and the stream name rule', async () => {
    const r = rig([accepted(2)]);
    const shipper = new LogShipper(r.options);
    shipper.push({ message: 'a', stream_name: 'good/name' });
    shipper.push({ message: 'b', stream_name: 'bad name' });
    const result = await shipper.flush();
    expect(result).toEqual({ linesSent: 2, notSent: {}, reports: [] });
    expect(sent(r.calls[0]).lines).toEqual([{ message: 'a', stream_name: 'good/name' }, { message: 'b' }]);
    expect(r.calls[0]?.headers['Idempotency-Key']).toMatch(/^wt15node-[0-9a-f]{64}$/);
  });

  it('drops a blank message as invalid_payload and sends the rest', async () => {
    const r = rig([accepted(1)]);
    const shipper = new LogShipper(r.options);
    shipper.push({ message: '   ' });
    shipper.push({ message: 'ok' });
    const result = await shipper.flush();
    expect(result.linesSent).toBe(1);
    expect(result.notSent).toEqual({ invalid_payload: 1 });
    expect(result.reports).toHaveLength(1);
    expect(r.reports[0]?.message).toBe('WatchTower15 logs: lines not sent: invalid_payload 1');
    expect(r.reports[0]?.fields).toMatchObject({ wt15_report: true, wt15_lines: { invalid_payload: 1 } });
  });

  it('reports a missing token and a config failure, standing reasons at most hourly', async () => {
    const none = rig([accepted()], { token: null });
    const shipper = new LogShipper(none.options);
    shipper.push({ message: 'x' });
    expect(await shipper.flush()).toMatchObject({ linesSent: 0, notSent: { missing_token: 1 } });
    expect(none.reports).toHaveLength(1);
    shipper.push({ message: 'y' });
    expect((await shipper.flush()).reports).toHaveLength(0);
    expect(none.reports).toHaveLength(1);
    const throwing = rig([accepted()]);
    const failing = new LogShipper({
      ...throwing.options,
      client: () => {
        throw new ConfigurationError('no client yet');
      },
    });
    failing.push({ message: 'x' });
    failing.push({ message: 'y' });
    const first = await failing.flush();
    expect(first.notSent).toEqual({ config: 2 });
    expect(first.reports).toHaveLength(1);
    failing.push({ message: 'z' });
    const again = await failing.flush();
    expect(again.notSent).toEqual({ config: 1 });
    expect(again.reports).toHaveLength(0);
    expect(throwing.reports).toHaveLength(1);
  });

  it('opens the volume stop to Retry-After, holds a later flush without sending, probes when it ends, and clears on success', async () => {
    const r = rig([failure(429, 'log_volume_limit_reached', { 'Retry-After': '30' }), accepted(1)]);
    const shipper = new LogShipper(r.options);
    shipper.push({ message: 'a' });
    shipper.push({ message: 'b' });
    const first = await shipper.flush();
    expect(first.notSent).toEqual({ volume_limit: 2 });
    expect(first.reports).toHaveLength(1);
    expect(r.reports[0]?.fields?.wt15_until).toBe(new Date(T0 + 30_000).toISOString());
    expect(r.calls).toHaveLength(1);
    r.time.now = T0 + 10_000;
    shipper.push({ message: 'c' });
    expect((await shipper.flush()).notSent).toEqual({ volume_limit: 1 });
    expect(r.calls).toHaveLength(1);
    r.time.now = T0 + 31_000;
    shipper.push({ message: 'd' });
    const probe = await shipper.flush();
    expect(probe).toMatchObject({ linesSent: 1, notSent: {} });
    expect(r.calls).toHaveLength(2);
    shipper.push({ message: 'e' });
    expect((await shipper.flush()).linesSent).toBe(1);
  });

  it('caps a resumes_at far away at an hour, and holds an hour with neither Retry-After nor resumes_at', async () => {
    const far = rig([failure(429, 'log_volume_limit_reached', {}, { resumes_at: T0 + 10 * 3_600_000 })]);
    const a = new LogShipper(far.options);
    a.push({ message: 'a' });
    await a.flush();
    expect(far.reports[0]?.fields?.wt15_until).toBe(new Date(T0 + 3_600_000).toISOString());
    const none = rig([failure(429, 'log_volume_limit_reached')]);
    const b = new LogShipper(none.options);
    b.push({ message: 'a' });
    await b.flush();
    expect(none.reports[0]?.fields?.wt15_until).toBe(new Date(T0 + 3_600_000).toISOString());
  });

  it('holds a throttle for Retry-After, else 60 s, as rate_limited', async () => {
    const r = rig([problem(429, 'rate', {}, { 'Retry-After': '20' })]);
    const shipper = new LogShipper(r.options);
    shipper.push({ message: 'a' });
    expect((await shipper.flush()).notSent).toEqual({ rate_limited: 1 });
    expect(r.reports[0]?.fields?.wt15_until).toBe(new Date(T0 + 20_000).toISOString());
    const plain = rig([failure(429, null), failure(429, null)]);
    const second = new LogShipper(plain.options);
    second.push({ message: 'a' });
    expect((await second.flush()).notSent).toEqual({ rate_limited: 1 });
    expect(plain.reports[0]?.fields?.wt15_until).toBe(new Date(T0 + 60_000).toISOString());
  });

  it('counts a connection error after its retry, holds 60 s, and probes after 10 s when the hold ends', async () => {
    const r = rig([networkError('ECONNRESET'), networkError('ECONNRESET'), accepted()]);
    const shipper = new LogShipper(r.options);
    shipper.push({ message: 'a' });
    expect((await shipper.flush()).notSent).toEqual({ connection: 1 });
    expect(r.calls).toHaveLength(2);
    r.time.now = T0 + 30_000;
    shipper.push({ message: 'b' });
    expect((await shipper.flush()).notSent).toEqual({ held: 1 });
    expect(r.calls).toHaveLength(2);
    r.time.now = T0 + 61_000;
    shipper.push({ message: 'c' });
    expect(await shipper.flush()).toMatchObject({ linesSent: 1 });
    expect(r.calls).toHaveLength(3);
  });

  it('names the status as rejected_<status>: a 5xx after its retry and a 403 hold 60 s; a 422 holds nothing; a 404 and a 3xx stand', async () => {
    const five = rig([failure(500, null), failure(500, null)]);
    const a = new LogShipper(five.options);
    a.push({ message: 'a' });
    expect((await a.flush()).notSent).toEqual({ rejected_500: 1 });
    a.push({ message: 'b' });
    expect((await a.flush()).notSent).toEqual({ held: 1 });
    const forbidden = rig([failure(403, null)]);
    const b = new LogShipper(forbidden.options);
    b.push({ message: 'a' });
    expect((await b.flush()).notSent).toEqual({ rejected_403: 1 });
    const bad = rig([failure(422, null), accepted()]);
    const c = new LogShipper(bad.options);
    c.push({ message: 'a' });
    expect((await c.flush()).notSent).toEqual({ rejected_422: 1 });
    c.push({ message: 'b' });
    expect((await c.flush()).linesSent).toBe(1);
    const missing = rig([failure(404, null), failure(404, null)]);
    const d = new LogShipper(missing.options);
    d.push({ message: 'a' });
    expect((await d.flush()).reports).toHaveLength(1);
    d.push({ message: 'b' });
    expect((await d.flush()).reports).toHaveLength(0);
    const redirect = rig([new Response(null, { status: 302, headers: { Location: 'https://x.example' } })]);
    const e = new LogShipper(redirect.options);
    e.push({ message: 'a' });
    expect((await e.flush()).notSent).toEqual({ rejected_302: 1 });
  });

  it('counts a failure of its own as internal', async () => {
    const r = rig([accepted()]);
    const shipper = new LogShipper({
      ...r.options,
      client: () => {
        throw new Error('broken');
      },
    });
    shipper.push({ message: 'a' });
    expect((await shipper.flush()).notSent).toEqual({ internal: 1 });
  });

  it('writes one report per flush, naming each reason with its lines', async () => {
    const r = rig([failure(429, 'log_volume_limit_reached', { 'Retry-After': '5' })]);
    const shipper = new LogShipper(r.options);
    for (const l of [{ message: ' ' }, { message: 'b' }, { message: 'c' }]) shipper.push(l);
    await shipper.flush();
    expect(r.reports).toHaveLength(1);
    expect(r.reports[0]?.message).toMatch(/^WatchTower15 logs: lines not sent: /);
    expect(r.reports[0]?.message).toContain('invalid_payload 1');
    expect(r.reports[0]?.message).toContain('volume_limit 2');
  });
});

describe('L2 never recurses', () => {
  it('drops a report record routed back into the shipper, and a line logged while a report is written', async () => {
    const r = rig([accepted()]);
    let shipper: LogShipper | null = null;
    const loop = {
      debug: (): void => undefined,
      info: (): void => undefined,
      error: (): void => undefined,
      warn: (message: string, fields?: Record<string, unknown>): void => {
        shipper?.push({ message, ...fields });
        shipper?.push({ message: `${message} (again)` });
      },
    };
    shipper = new LogShipper({ ...r.options, selfLogger: loop });
    shipper.push({ message: '   ' });
    const result = await shipper.flush();
    expect(result.reports).toHaveLength(1);
    expect(shipper.queued).toBe(0);
    shipper.push({ message: 'x', wt15_report: true });
    expect(shipper.queued).toBe(0);
    expect(r.calls).toHaveLength(0);
  });
});

describe('L3 the bounded queue', () => {
  it('keeps 10,000 lines of 10,001 and counts overflow 1, with ingest down', async () => {
    const r = rig([networkError('ECONNRESET')]);
    const shipper = new LogShipper({ ...r.options, batchSize: 100_000 });
    for (let i = 0; i < 10_001; i += 1) shipper.push({ message: `l${i}` });
    expect(shipper.queued).toBe(10_000);
    const result = await shipper.flush();
    expect(result.notSent).toEqual({ connection: 10_000, overflow: 1 });
    expect(result.linesSent).toBe(0);
  });
});

describe('L4 the Logger', () => {
  it("builds the message as PHP's Psr3Logger does: placeholders, the context as JSON, an err as its stack", async () => {
    const r = rig([accepted(3)]);
    const logger = new Logger({ client: r.client, stream: 'billing', flushIntervalMs: false });
    logger.info('User {user} paid {amount}', { user: 'ann', amount: 3 });
    logger.error('Payment failed', { order: 42, err: new Error('boom') });
    logger.warning('plain');
    await logger.flush();
    const [first, second, third] = sent(r.calls[0]).lines as {
      message: string;
      log_level: string;
      stream_name: string;
      logged_at: string;
    }[];
    expect(first?.message).toBe('User ann paid 3 {"user":"ann","amount":3}');
    expect(first?.log_level).toBe('info');
    expect(first?.stream_name).toBe('billing');
    expect(first?.logged_at).toBe(new Date(T0).toISOString());
    expect(second?.message.startsWith('Payment failed {"order":42}\nError: boom')).toBe(true);
    expect(second?.message).toContain('at ');
    expect(third?.message).toBe('plain');
    expect(third?.log_level).toBe('warning');
  });

  it('takes the stream name from stream, else from name, and drops one that fails the rule', async () => {
    const r = rig([accepted(1), accepted(1), accepted(1), accepted(1)]);
    for (const [options, expected] of [
      [{ stream: 'billing' }, 'billing'],
      [{ name: 'api' }, 'api'],
      [{ name: 'my app' }, undefined],
      [{ stream: 'one', name: 'two' }, 'one'],
    ] as const) {
      const logger = new Logger({ client: r.client, flushIntervalMs: false, ...options });
      logger.info('hello');
      await logger.flush();
      expect(sent(r.calls.at(-1)).lines[0]?.stream_name).toBe(expected);
    }
  });

  it('refuses an unknown level, and ignores a record carrying wt15_report', async () => {
    const r = rig([accepted()]);
    const logger = new Logger({ client: r.client, flushIntervalMs: false });
    expect(() => logger.log('loud', 'x')).toThrow(/Unknown log level/);
    logger.info('x', { wt15_report: true });
    expect((await logger.flush()).linesSent).toBe(0);
    expect(r.calls).toHaveLength(0);
  });

  it('with flushIntervalMs false starts no timer, and flush() sends 2,500 lines in three chunks', async () => {
    const spy = vi.spyOn(globalThis, 'setInterval');
    const r = rig([accepted(1000), accepted(1000), accepted(500)]);
    const logger = new Logger({ client: r.client, flushIntervalMs: false, batchSize: 10_000, stream: 's' });
    for (let i = 0; i < 2500; i += 1) logger.info(`m${i}`);
    expect(spy).not.toHaveBeenCalled();
    expect(r.calls).toHaveLength(0);
    expect(await logger.flush()).toEqual({ linesSent: 2500, notSent: {}, reports: [] });
    expect(r.calls).toHaveLength(3);
    expect(r.calls.map((c) => sent(c).lines.length)).toEqual([1000, 1000, 500]);
    spy.mockRestore();
  });

  it('flushes by itself when a batch fills, and on a real interval', async () => {
    const r = rig([accepted(2), accepted(1)]);
    const logger = new Logger({ client: r.client, batchSize: 2, flushIntervalMs: 20 });
    logger.info('a');
    logger.info('b');
    await vi.waitFor(() => {
      expect(r.calls).toHaveLength(1);
    });
    logger.info('c');
    await vi.waitFor(() => {
      expect(r.calls).toHaveLength(2);
    });
    await logger.close();
  });
});
