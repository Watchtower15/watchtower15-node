import { describe, expect, it } from 'vitest';
import { WatchTower15 } from '../src/client.js';
import { RateLimitError, WatchTower15Error } from '../src/core/errors.js';
import { apiKey } from './helpers.js';
import { json, scripted } from './support.js';
import type { Step } from './support.js';

import { CLOCK_KEY as CLOCK } from '../src/core/clock.js';

function paged(
  steps: Step[],
  now = 1_700_000_000_000,
): { client: WatchTower15; calls: ReturnType<typeof scripted>['calls']; sleeps: number[] } {
  const script = scripted(steps);
  const sleeps: number[] = [];
  const client = new WatchTower15({
    apiKey: apiKey('1'),
    fetch: script.fetch,
    [CLOCK]: {
      now: (): number => now,
      sleep: (ms: number): Promise<void> => {
        sleeps.push(ms);
        return Promise.resolve();
      },
    },
  });
  return { client, calls: script.calls, sleeps };
}

/** A time list's answer (log search): `next_cursor` and `total`, as the API sends it. */
const timed = (items: string[], next: string | null, headers: Record<string, string> = {}): Response =>
  json(200, { data: items.map((uuid) => ({ uuid })), next_cursor: next, total: null, meta: { note: 'm' } }, headers);

/** A page list's answer: `current_page`, `per_page`, `last_page` and `total`, as the API sends it (Plan WT15-API-00031 D6). */
const page = (items: string[], current: number, last: number, headers: Record<string, string> = {}): Response => {
  const fields = { current_page: current, per_page: 2, last_page: last, total: 5 };
  return json(200, { data: items.map((uuid) => ({ uuid })), ...fields, meta: { note: 'm' } }, headers);
};

describe('G2 paging', () => {
  it('walks a page list by page to last_page with the same params, fetching a page only when the last is used up', async () => {
    const { client, calls } = paged([page(['a', 'b'], 1, 3), page(['c', 'd'], 2, 3), page(['e'], 3, 3)]);
    const seen: string[] = [];
    const walk = client.servers.list({ per_page: 2, health: ['critical'] });
    for await (const server of walk) {
      seen.push((server as unknown as { uuid: string }).uuid);
      if (seen.length === 1) expect(calls).toHaveLength(1);
    }
    expect(seen).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(calls.map((c) => new URL(c.url).searchParams.get('page'))).toEqual([null, '2', '3']);
    expect(calls.map((c) => new URL(c.url).searchParams.get('cursor'))).toEqual([null, null, null]);
    expect(calls[1]?.url).toContain('health[]=critical&page=2&per_page=2');
  });

  it('gives the first Page by await, with data, the page fields, total, meta, hasNextPage and getNextPage; the last has none', async () => {
    const { client, calls } = paged([page(['a'], 1, 2), page(['b'], 2, 2)]);
    const first = await client.servers.list();
    expect(first.data).toEqual([{ uuid: 'a' }]);
    expect(first.currentPage).toBe(1);
    expect(first.perPage).toBe(2);
    expect(first.lastPage).toBe(2);
    expect(first.nextCursor).toBeNull();
    expect(first.total).toBe(5);
    expect(first.meta).toEqual({ note: 'm' });
    expect(first.hasNextPage()).toBe(true);
    const last = await first.getNextPage();
    expect(last.data).toEqual([{ uuid: 'b' }]);
    expect(last.currentPage).toBe(2);
    expect(last.hasNextPage()).toBe(false);
    await expect(last.getNextPage()).rejects.toBeInstanceOf(WatchTower15Error);
    expect(calls).toHaveLength(2);
    expect(first.response.status).toBe(200);
  });

  it('reads an empty page list in one call', async () => {
    const { client, calls } = paged([json(200, { data: [], current_page: 1, per_page: 25, last_page: 1, total: 0 })]);
    const seen: unknown[] = [];
    for await (const item of client.servers.list()) seen.push(item);
    expect(seen).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it('walks a time list with the cursor, the same params each time', async () => {
    const { client, calls } = paged([timed(['a', 'b'], 'c1'), timed(['c', 'd'], 'c2'), timed(['e'], null)]);
    const seen: string[] = [];
    const walk = client.logs.search({ per_page: 2, period: '1h' });
    for await (const line of walk) {
      seen.push((line as unknown as { uuid: string }).uuid);
      if (seen.length === 1) expect(calls).toHaveLength(1);
    }
    expect(seen).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(calls.map((c) => new URL(c.url).searchParams.get('cursor'))).toEqual([null, 'c1', 'c2']);
    expect(calls.map((c) => new URL(c.url).searchParams.get('page'))).toEqual([null, null, null]);
    expect(calls[2]?.url).toContain('cursor=c2&per_page=2&period=1h');
    const first = await paged([timed(['a'], 'c1')]).client.logs.search();
    expect(first.nextCursor).toBe('c1');
    expect(first.currentPage).toBeNull();
    expect(first.lastPage).toBeNull();
    expect(first.total).toBeNull();
    expect(first.hasNextPage()).toBe(true);
  });

  it('iterates one Page with for await too', async () => {
    const { client } = paged([page(['a'], 1, 2), page(['b'], 2, 2)]);
    const first = await client.servers.list();
    const seen: unknown[] = [];
    for await (const item of first) seen.push(item);
    expect(seen).toEqual([{ uuid: 'a' }, { uuid: 'b' }]);
  });
});

describe('G3 pacing', () => {
  const limited = (resetInSeconds: number): Record<string, string> => ({
    'X-RateLimit-Limit': '60',
    'X-RateLimit-Remaining': '0',
    'X-RateLimit-Reset': String(1_700_000_000 + resetInSeconds),
  });

  it('waits 30 s for a reset that is 30 s away, on the clock, before the next page', async () => {
    const { client, calls, sleeps } = paged([page(['a'], 1, 2, limited(30)), page(['b'], 2, 2)]);
    const seen: unknown[] = [];
    for await (const item of client.servers.list()) seen.push(item);
    expect(seen).toHaveLength(2);
    expect(sleeps).toEqual([30_000]);
    expect(calls).toHaveLength(2);
  });

  it('throws RateLimitError for a reset 90 s away, naming the seconds, without sending the next request', async () => {
    const { client, calls, sleeps } = paged([page(['a'], 1, 2, limited(90)), page(['b'], 2, 2)]);
    const first = await client.servers.list();
    const error = (await first.getNextPage().catch((e: unknown) => e)) as RateLimitError;
    expect(error).toBeInstanceOf(RateLimitError);
    expect(error.retryAfter).toBe(90);
    expect(error.status).toBe(429);
    expect(error.message).toContain('90 seconds');
    expect(sleeps).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it("takes the call's maxRetryWait as the cap, and does not wait when Remaining is above 0 or the reset has passed", async () => {
    const { client, sleeps } = paged([page(['a'], 1, 2, limited(90)), page(['b'], 2, 2)]);
    for await (const item of client.servers.list(undefined, { maxRetryWait: 120_000 })) void item;
    expect(sleeps).toEqual([90_000]);
    const open = paged([page(['a'], 1, 2, { ...limited(90), 'X-RateLimit-Remaining': '5' }), page(['b'], 2, 2)]);
    for await (const item of open.client.servers.list()) void item;
    expect(open.sleeps).toEqual([]);
    const past = paged([page(['a'], 1, 2, limited(-5)), page(['b'], 2, 2)]);
    for await (const item of past.client.servers.list()) void item;
    expect(past.sleeps).toEqual([]);
  });
});
