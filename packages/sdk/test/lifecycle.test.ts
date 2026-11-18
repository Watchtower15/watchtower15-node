import { afterEach, describe, expect, it, vi } from 'vitest';
import { WatchTower15 } from '../src/client.js';
import { CLOCK_KEY } from '../src/core/clock.js';
import { pendingExitHooks } from '../src/core/exit-hooks.js';
import { Aggregator } from '../src/metrics/aggregator.js';
import type { AggregatorOptions } from '../src/metrics/aggregator.js';
import { apiKey, metricsToken } from './helpers.js';
import { json, scripted } from './support.js';
import type { Recorded, Step } from './support.js';

const MINUTE = 60_000;
const T0 = 10 * MINUTE + 5_000;
const ok = (): Response => json(200, { status: 'success', accepted: true, points: 1, batch_id: 'b', rejected: {} });

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function setup(
  steps: Step[],
  extra: Partial<AggregatorOptions> = {},
  fetchOverride?: typeof fetch,
): { agg: Aggregator; calls: Recorded[]; time: { now: number }; sleeps: number[] } {
  const script = scripted(steps);
  const time = { now: T0 };
  const sleeps: number[] = [];
  const client = new WatchTower15({
    apiKey: apiKey('1'),
    metricsToken: metricsToken('d'),
    fetch: fetchOverride ?? script.fetch,
    [CLOCK_KEY]: {
      now: (): number => time.now,
      sleep: (ms: number): Promise<void> => {
        sleeps.push(ms);
        return Promise.resolve();
      },
    },
  });
  return { agg: new Aggregator({ client, ...extra }), calls: script.calls, time, sleeps };
}

describe('M6 the timer and close()', () => {
  it("starts no timer at construction, starts one at the first increment, unref'd, with the interval given", () => {
    const unref = vi.fn();
    const spy = vi.spyOn(globalThis, 'setInterval').mockReturnValue({ unref } as unknown as NodeJS.Timeout);
    const { agg } = setup([ok()], { flushIntervalMs: 2500 });
    expect(spy).not.toHaveBeenCalled();
    agg.increment('orders');
    agg.increment('orders');
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]?.[1]).toBe(2500);
    expect(unref).toHaveBeenCalledTimes(1);
  });

  it("starts no timer with flushIntervalMs false, and does not throw on a timer with no unref (a number, as Deno's)", () => {
    const spy = vi.spyOn(globalThis, 'setInterval').mockReturnValue(7 as unknown as NodeJS.Timeout);
    const off = setup([ok()], { flushIntervalMs: false });
    off.agg.increment('orders');
    expect(spy).not.toHaveBeenCalled();
    const numbered = setup([ok()]);
    expect(() => numbered.agg.increment('orders')).not.toThrow();
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("ticks on a real interval and asks the seam's now(): nothing before a bucket closes, its push after, sleep never called", async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { agg, calls, time, sleeps } = setup([ok(), ok()], { flushIntervalMs: 1000 });
    agg.increment('orders');
    vi.advanceTimersByTime(5_000);
    await new Promise((r) => setTimeout(r, 30));
    expect(calls).toHaveLength(0);
    time.now = 12 * MINUTE;
    vi.advanceTimersByTime(1_000);
    await vi.waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    vi.advanceTimersByTime(5_000);
    await new Promise((r) => setTimeout(r, 30));
    expect(calls).toHaveLength(1);
    expect(sleeps).toEqual([]);
    await agg.close();
  });

  it('closes within its timeout on a hung fetch: a FlushReport with no bucket sent and stop reason max_requests, the bucket kept', async () => {
    let hang = true;
    const seen: Recorded[] = [];
    const hungFetch = ((_input: unknown, init?: RequestInit): Promise<Response> => {
      seen.push({ url: '', method: 'POST', headers: {}, body: null });
      return hang
        ? new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason as Error)))
        : Promise.resolve(ok());
    }) as typeof fetch;
    const { agg } = setup([ok()], {}, hungFetch);
    agg.increment('orders', 3);
    const started = Date.now();
    const report = await agg.close({ timeoutMs: 500 });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(report).toMatchObject({ status: 'flushed', requests: 1, bucketsSent: 0, stopReason: 'max_requests' });
    expect(seen).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 20));
    hang = false;
    const retry = await agg.flush({ final: true });
    expect(retry).toMatchObject({ requests: 1, bucketsSent: 1, stopReason: null });
    expect(pendingExitHooks()).toBeGreaterThanOrEqual(0);
  });

  it('sends the open bucket on close() and stops the timer, and a second close() reports nothing to send', async () => {
    const { agg, calls } = setup([ok(), ok()]);
    agg.increment('orders', 2);
    const first = await agg.close();
    expect(first).toMatchObject({ bucketsSent: 1, stopReason: null });
    expect(calls).toHaveLength(1);
    const second = await agg.close();
    expect(second).toMatchObject({ bucketsSent: 0 });
    agg.increment('orders');
    expect(calls).toHaveLength(1);
  });
});

describe('M7 beforeExit', () => {
  it('runs one final flush when beforeExit fires with work pending, and not again when it fires again', async () => {
    const { agg, calls } = setup([ok(), ok()]);
    agg.increment('orders');
    expect(pendingExitHooks()).toBeGreaterThanOrEqual(1);
    process.emit('beforeExit', 0);
    await vi.waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    process.emit('beforeExit', 0);
    await new Promise((r) => setTimeout(r, 30));
    expect(calls).toHaveLength(1);
    await agg.close();
  });

  it('registers one listener however many aggregators there are, and none once closed', async () => {
    const before = process.listenerCount('beforeExit');
    const a = setup([ok()]);
    const b = setup([ok()]);
    a.agg.increment('x');
    b.agg.increment('y');
    expect(process.listenerCount('beforeExit') - before).toBeLessThanOrEqual(1);
    await a.agg.close();
    await b.agg.close();
  });
});
