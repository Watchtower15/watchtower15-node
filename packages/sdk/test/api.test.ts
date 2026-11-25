import { describe, expect, it } from 'vitest';
import { WatchTower15, stateOf } from '../src/client.js';
import { OperationsRunner } from '../src/api/operations.js';
import { ConfigurationError, NotFoundError } from '../src/core/errors.js';
import type { OperationInfo } from '../src/generated/operations.js';
import { systemClock } from '../src/core/clock.js';
import { apiKey } from './helpers.js';
import { json, networkError, problem, scripted } from './support.js';
import type { Step } from './support.js';

const BASE = 'https://rest.watchtower15.com/v1';
const UUID = '00000000-0000-4000-8000-000000000001';

function clientWith(steps: Step[]): { client: WatchTower15; calls: ReturnType<typeof scripted>['calls'] } {
  const script = scripted(steps);
  const client = new WatchTower15({
    apiKey: apiKey('1'),
    fetch: script.fetch,
    maxRetries: 2,
    [Symbol.for('watchtower15.clock')]: { now: (): number => 0, sleep: (): Promise<void> => Promise.resolve() },
  });
  return { client, calls: script.calls };
}

describe('the operations runner', () => {
  it('fills the path with percent-encoded ids, sends GET reads unkeyed and reads the data', async () => {
    const { client, calls } = clientWith([json(200, { data: { uuid: UUID, name: 'web 1' } })]);
    const server = await client.servers.view('a b/c');
    expect(server).toEqual({ uuid: UUID, name: 'web 1' });
    expect(calls[0]?.url).toBe(`${BASE}/servers/a%20b%2Fc`);
    expect(calls[0]?.method).toBe('GET');
    expect(calls[0]?.headers['Idempotency-Key']).toBeUndefined();
    expect(calls[0]?.headers.Authorization).toMatch(/^Bearer wt15ak_/);
  });

  it('refuses an empty path value naming it, and an object query value naming its parameter, nothing sent', async () => {
    const { client, calls } = clientWith([json(200, { data: {} })]);
    await expect(client.servers.view('')).rejects.toThrow(/server_uuid/);
    await expect(client.servers.view('')).rejects.toBeInstanceOf(ConfigurationError);
    await expect(client.servers.list({ weird: { a: 1 } } as never)).rejects.toThrow(/weird/);
    expect(calls).toHaveLength(0);
  });
});

describe('G9 the query', () => {
  it('sorts the keys, leaves out null and undefined, lists as name[]=v, booleans 1 and 0, a Date as epoch ms, RFC 3986 for strings', async () => {
    const { client, calls } = clientWith([json(200, { data: [], current_page: 1, per_page: 25, last_page: 1, total: 0 })]);
    const when = new Date(1_700_000_123_456);
    await client.servers.list({ f: "!'()* &/", b: ['x', null, 'y'], e: when, c: true, d: false, g: null, h: undefined } as never);
    expect(calls[0]?.url).toBe(`${BASE}/servers?b[]=x&b[]=y&c=1&d=0&e=1700000123456&f=%21%27%28%29%2A%20%26%2F`);
  });
});

describe('G4 writes', () => {
  const create = { name: 'ops', type: 'webhook', webhook_url: 'https://example.com/hook' };

  it('keys a marked write and retries it after a 503 with the same key and bytes', async () => {
    const { client, calls } = clientWith([problem(503, 'down'), json(201, { data: { uuid: UUID } })]);
    const made = await client.alarmChannels.create(create);
    expect(made).toEqual({ uuid: UUID });
    expect(calls).toHaveLength(2);
    expect(calls[0]?.headers['Idempotency-Key']).toMatch(/^[0-9a-f-]{36}$/);
    expect(calls[1]?.headers['Idempotency-Key']).toBe(calls[0]?.headers['Idempotency-Key']);
    expect(calls[1]?.body).toBe(calls[0]?.body);
    expect(JSON.parse(calls[0]?.body ?? '{}')).toEqual(create);
    expect(calls[0]?.headers['Content-Type']).toBe('application/json');
  });

  it('keys an unmarked write too, never resends it after a 503, resends it after a refused connection with the same key', async () => {
    const unmarked: Record<string, OperationInfo> = {
      'public.things.make': {
        method: 'POST',
        path: '/things',
        pathParams: [],
        queryParams: [],
        bodyParams: ['name'],
        paged: false,
        retryPolicy: 'connect_only',
        status: 200,
        shape: 'data',
        scopes: [],
      },
    };
    for (const [steps, expected] of [
      [[problem(503, 'down'), json(200, { data: {} })], 1],
      [[networkError('ECONNREFUSED'), json(200, { data: {} })], 2],
    ] as const) {
      const { client, calls } = clientWith([...steps]);
      const runner = new OperationsRunner({ sender: stateOf(client).sender, apiUrl: BASE, clock: systemClock, operations: unmarked });
      await runner.call('public.things.make', [], { name: 'x' }, undefined).then(
        () => undefined,
        () => undefined,
      );
      expect(calls).toHaveLength(expected);
      expect(calls[0]?.headers['Idempotency-Key']).toMatch(/^[0-9a-f-]{36}$/);
      if (expected === 2) expect(calls[1]?.headers['Idempotency-Key']).toBe(calls[0]?.headers['Idempotency-Key']);
    }
  });

  it('uses a caller key and refuses one of 256 characters, nothing sent; refuses a key on a read', async () => {
    const { client, calls } = clientWith([json(201, { data: {} })]);
    await client.alarmChannels.create(create, { idempotencyKey: 'my-key-1' });
    expect(calls[0]?.headers['Idempotency-Key']).toBe('my-key-1');
    await expect(client.alarmChannels.create(create, { idempotencyKey: 'k'.repeat(256) })).rejects.toBeInstanceOf(ConfigurationError);
    await expect(client.alarmChannels.create(create, { idempotencyKey: 'has space' })).rejects.toBeInstanceOf(ConfigurationError);
    await expect(client.servers.view(UUID, undefined, { idempotencyKey: 'abc' } as never)).rejects.toBeInstanceOf(ConfigurationError);
    expect(calls).toHaveLength(1);
  });

  it('answers a 204 delete with nothing and reports a replay', async () => {
    const { client, calls } = clientWith([
      new Response(null, { status: 204 }),
      json(201, { data: { uuid: UUID } }, { 'Idempotent-Replayed': 'true' }),
    ]);
    expect(await client.alarmChannels.delete(UUID)).toBeUndefined();
    expect(calls[0]?.method).toBe('DELETE');
    expect(calls[0]?.body).toBeNull();
    const { response } = await client.alarmChannels.create(create).withResponse();
    expect(response.replayed).toBe(true);
  });
});

describe('G7 the raw response', () => {
  it('gives the data with ResponseInfo from withResponse(), the unread Response from asResponse(), and a NotFoundError that carries the same facts', async () => {
    const headers = {
      'X-RateLimit-Limit': '60',
      'X-RateLimit-Remaining': '59',
      'X-RateLimit-Reset': '1700000100',
      'X-Request-Id': 'req-9',
    };
    const { client } = clientWith([
      json(200, { data: { uuid: UUID } }, headers),
      json(200, { data: { uuid: UUID } }, headers),
      problem(404, 'not_found', { request_id: '' }, headers),
    ]);
    const withResponse = await client.servers.view(UUID).withResponse();
    expect(withResponse.data).toEqual({ uuid: UUID });
    expect(withResponse.response).toMatchObject({ status: 200, requestID: 'req-9', operation: 'public.servers.view', replayed: false });
    expect(withResponse.response.rateLimit).toEqual({ limit: 60, remaining: 59, resetAt: 1_700_000_100_000 });
    const raw = await client.servers.view(UUID).asResponse();
    expect(raw.bodyUsed).toBe(false);
    expect(await raw.json()).toEqual({ data: { uuid: UUID } });
    const error = (await client.servers.view(UUID).catch((e: unknown) => e)) as NotFoundError;
    expect(error).toBeInstanceOf(NotFoundError);
    expect(error.response?.rateLimit).toEqual({ limit: 60, remaining: 59, resetAt: 1_700_000_100_000 });
    expect(error.requestID).toBe('req-9');
  });

  it('starts a request only when the promise is consumed, once', async () => {
    const { client, calls } = clientWith([json(200, { data: { uuid: UUID } })]);
    const promise = client.servers.view(UUID);
    expect(calls).toHaveLength(0);
    await Promise.all([promise, promise.withResponse(), promise.asResponse()]);
    expect(calls).toHaveLength(1);
  });
});

describe('G8 a read model sent back', () => {
  it('keeps an unknown field and an unknown enum value and sends both as read', async () => {
    const read = {
      name: 'ops',
      active: true,
      webhook_url: 'https://example.com/hook',
      type: 'not-yet-known-type',
      future_field: { nested: [1, 2] },
    };
    const { client, calls } = clientWith([json(200, { data: read }), json(200, { data: read })]);
    const model = (await client.alarmChannels.update(UUID, { name: 'ops' })) as unknown as typeof read;
    expect(model.future_field).toEqual({ nested: [1, 2] });
    expect(model.type).toBe('not-yet-known-type');
    await client.alarmChannels.update(UUID, model);
    expect(JSON.parse(calls[1]?.body ?? '{}')).toEqual(read);
    expect(calls[1]?.url).toBe(`${BASE}/alarm-channels/${UUID}`);
  });
});
