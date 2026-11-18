import { describe, expect, it } from 'vitest';
import { WatchTower15 } from '../src/client.js';
import { CLOCK_KEY } from '../src/core/clock.js';
import { ConfigurationError, WaiterTimeoutError } from '../src/core/errors.js';
import { apiKey } from './helpers.js';
import { json, scripted } from './support.js';
import type { Step } from './support.js';

const BASE = 'https://rest.watchtower15.com/v1';

function make(steps: Step[]): {
  client: WatchTower15;
  calls: ReturnType<typeof scripted>['calls'];
  sleeps: number[];
  time: { now: number };
} {
  const script = scripted(steps);
  const sleeps: number[] = [];
  const time = { now: 0 };
  const client = new WatchTower15({
    apiKey: apiKey('1'),
    fetch: script.fetch,
    [CLOCK_KEY]: {
      now: (): number => time.now,
      sleep: (ms: number): Promise<void> => {
        sleeps.push(ms);
        time.now += ms;
        return Promise.resolve();
      },
    },
  });
  return { client, calls: script.calls, sleeps, time };
}

const OK = (): Response => json(200, { data: { ok: true } });

describe('me()', () => {
  it('reads GET /v1/me, unkeyed, and refuses a key on it', async () => {
    const { client, calls } = make([json(200, { data: { key: {}, user: {}, organisation: {} } })]);
    expect(await client.me()).toEqual({ key: {}, user: {}, organisation: {} });
    expect(calls[0]?.url).toBe(`${BASE}/me`);
    expect(calls[0]?.headers['Idempotency-Key']).toBeUndefined();
    await expect(client.me({ idempotencyKey: 'abc' } as never)).rejects.toBeInstanceOf(ConfigurationError);
    expect(calls).toHaveLength(1);
  });
});

describe('G5 request()', () => {
  it('keys a POST, a PUT and a DELETE, never a PATCH; sends a body for POST, PUT, PATCH and the leftovers of a GET and a DELETE in the query', async () => {
    const { client, calls } = make([OK(), OK(), OK(), OK(), OK(), OK()]);
    await client.request('POST', '/things', { name: 'a' });
    await client.request('PUT', '/things/{id}', { id: 'x1', name: 'b' });
    await client.request('DELETE', '/things/{id}', { id: 'x1', force: true });
    await client.request('PATCH', '/things/{id}', { id: 'x1', name: 'c' });
    await client.request('GET', '/things', { limit: 5, tags: ['a', 'b'] });
    await client.request('GET', '/things');
    const keyed = calls.map((c) => c.headers['Idempotency-Key'] !== undefined);
    expect(keyed).toEqual([true, true, true, false, false, false]);
    expect(calls[0]?.url).toBe(`${BASE}/things`);
    expect(calls[0]?.body).toBe('{"name":"a"}');
    expect(calls[1]?.url).toBe(`${BASE}/things/x1`);
    expect(calls[1]?.body).toBe('{"name":"b"}');
    expect(calls[2]?.url).toBe(`${BASE}/things/x1?force=1`);
    expect(calls[2]?.body).toBeNull();
    expect(calls[3]?.body).toBe('{"name":"c"}');
    expect(calls[4]?.url).toBe(`${BASE}/things?limit=5&tags[]=a&tags[]=b`);
    expect(calls[5]?.body).toBeNull();
  });

  it('answers a 204 as { data: null } for a POST and a DELETE and returns the decoded envelope otherwise', async () => {
    const { client } = make([
      new Response(null, { status: 204 }),
      new Response(null, { status: 204 }),
      json(200, { data: [1], next_cursor: 'n', total: 1, meta: { a: 1 } }),
    ]);
    expect(await client.request('POST', '/things/x/act')).toEqual({ data: null });
    expect(await client.request('DELETE', '/things/x')).toEqual({ data: null });
    expect(await client.request('GET', '/things')).toEqual({ data: [1], next_cursor: 'n', total: 1, meta: { a: 1 } });
  });

  it('names an unfilled placeholder, and refuses a bad method or path form, nothing sent', async () => {
    const { client, calls } = make([OK()]);
    await expect(client.request('GET', '/things/{thing_uuid}', {})).rejects.toThrow(/thing_uuid/);
    await expect(client.request('GET', '/things/{thing_uuid}', { thing_uuid: '' })).rejects.toThrow(/thing_uuid/);
    await expect(client.request('GET', '/things/{thing_uuid}', { thing_uuid: {} })).rejects.toThrow(/thing_uuid/);
    await expect(client.request('TRACE', '/things')).rejects.toThrow(/method/);
    for (const path of [
      'things',
      '/a/../b',
      '/a?x=1',
      '/a#f',
      'https://evil/x',
      '/a%2Eb',
      '/a%2fb',
      '/a%2Fb',
      '/a%2eb',
      '/a\nb',
      '/a\u0000b',
    ]) {
      await expect(client.request('GET', path), path).rejects.toBeInstanceOf(ConfigurationError);
      await expect(client.request('GET', path), path).rejects.toThrow(/path/);
    }
    expect(calls).toHaveLength(0);
  });

  it('refuses a caller key on a GET and on a PATCH, accepts one on a POST', async () => {
    const { client, calls } = make([OK()]);
    await expect(client.request('GET', '/things', {}, { idempotencyKey: 'k1' })).rejects.toThrow(/idempotencyKey/);
    await expect(client.request('PATCH', '/things/x', {}, { idempotencyKey: 'k1' })).rejects.toThrow(/idempotencyKey/);
    expect(calls).toHaveLength(0);
    await client.request('POST', '/things', { a: 1 }, { idempotencyKey: 'k1' });
    expect(calls[0]?.headers['Idempotency-Key']).toBe('k1');
  });
});

describe('G6 waitUntilFinished()', () => {
  const scan = (status: string): Response => json(200, { data: { scan_uuid: 'S1', status } });

  it('polls queued, running, completed on the clock and returns the scan', async () => {
    const { client, calls, sleeps } = make([scan('queued'), scan('running'), scan('completed')]);
    const done = await client.scans.waitUntilFinished('S1');
    expect(done.status).toBe('completed');
    expect(calls).toHaveLength(3);
    expect(sleeps).toEqual([5000, 5000]);
    expect(calls[0]?.url).toBe(`${BASE}/scans/S1`);
  });

  it('ends the wait on a status it does not know', async () => {
    const { client } = make([scan('queued'), scan('failed-in-a-new-way')]);
    expect((await client.scans.waitUntilFinished('S1')).status).toBe('failed-in-a-new-way');
  });

  it('throws WaiterTimeoutError carrying the last scan once the timeout would pass', async () => {
    const { client, calls } = make([scan('running')]);
    const error = (await client.scans
      .waitUntilFinished('S1', { timeoutMs: 12_000, pollIntervalMs: 5000 })
      .catch((e: unknown) => e)) as WaiterTimeoutError;
    expect(error).toBeInstanceOf(WaiterTimeoutError);
    expect((error.scan as { status: string }).status).toBe('running');
    expect(calls).toHaveLength(3);
  });

  it('refuses a pollIntervalMs of 0 or less and a negative timeoutMs before any poll', async () => {
    const { client, calls } = make([scan('completed')]);
    await expect(client.scans.waitUntilFinished('S1', { pollIntervalMs: 0 })).rejects.toBeInstanceOf(ConfigurationError);
    await expect(client.scans.waitUntilFinished('S1', { pollIntervalMs: -1 })).rejects.toThrow(/pollIntervalMs/);
    await expect(client.scans.waitUntilFinished('S1', { timeoutMs: -1 })).rejects.toThrow(/timeoutMs/);
    expect(calls).toHaveLength(0);
    expect((await client.scans.waitUntilFinished('S1', { timeoutMs: 0 })).status).toBe('completed');
  });
});
