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

const page = (items: string[], next: string | null, headers: Record<string, string> = {}): Response =>
  json(200, { data: items.map((uuid) => ({ uuid })), next_cursor: next, total: 5, meta: { note: 'm' } }, headers);

describe('G2 paging', () => {
  it('walks three pages with the cursor, fetching a page only when the last is used up', async () => {
    const { client, calls } = paged([page(['a', 'b'], 'c1'), page(['c', 'd'], 'c2'), page(['e'], null)]);
    const seen: string[] = [];
    const walk = client.servers.list({ limit: 2, health: ['critical'] });
    for await (const server of walk) {
      seen.push((server as unknown as { uuid: string }).uuid);
      if (seen.length === 1) expect(calls).toHaveLength(1);
    }
    expect(seen).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(calls.map((c) => new URL(c.url).searchParams.get('cursor'))).toEqual([null, 'c1', 'c2']);
    expect(calls[1]?.url).toContain('health[]=critical&limit=2');
    expect(calls[2]?.url).toContain('cursor=c2');
  });

  it('gives the first Page by await, with data, nextCursor, total, meta, hasNextPage and getNextPage; the last has none', async () => {
    const { client, calls } = paged([page(['a'], 'c1'), page(['b'], null)]);
    const first = await client.servers.list();
    expect(first.data).toEqual([{ uuid: 'a' }]);
    expect(first.nextCursor).toBe('c1');
    expect(first.total).toBe(5);
    expect(first.meta).toEqual({ note: 'm' });
    expect(first.hasNextPage()).toBe(true);
    const last = await first.getNextPage();
    expect(last.data).toEqual([{ uuid: 'b' }]);
    expect(last.hasNextPage()).toBe(false);
    await expect(last.getNextPage()).rejects.toBeInstanceOf(WatchTower15Error);
    expect(calls).toHaveLength(2);
    expect(first.response.status).toBe(200);
  });

  it('iterates one Page with for await too', async () => {
    const { client } = paged([page(['a'], 'c1'), page(['b'], null)]);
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
    const { client, calls, sleeps } = paged([page(['a'], 'c1', limited(30)), page(['b'], null)]);
    const seen: unknown[] = [];
    for await (const item of client.servers.list()) seen.push(item);
    expect(seen).toHaveLength(2);
    expect(sleeps).toEqual([30_000]);
    expect(calls).toHaveLength(2);
  });

  it('throws RateLimitError for a reset 90 s away, naming the seconds, without sending the next request', async () => {
    const { client, calls, sleeps } = paged([page(['a'], 'c1', limited(90)), page(['b'], null)]);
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
    const { client, sleeps } = paged([page(['a'], 'c1', limited(90)), page(['b'], null)]);
    for await (const item of client.servers.list(undefined, { maxRetryWait: 120_000 })) void item;
    expect(sleeps).toEqual([90_000]);
    const open = paged([page(['a'], 'c1', { ...limited(90), 'X-RateLimit-Remaining': '5' }), page(['b'], null)]);
    for await (const item of open.client.servers.list()) void item;
    expect(open.sleeps).toEqual([]);
    const past = paged([page(['a'], 'c1', limited(-5)), page(['b'], null)]);
    for await (const item of past.client.servers.list()) void item;
    expect(past.sleeps).toEqual([]);
  });
});
