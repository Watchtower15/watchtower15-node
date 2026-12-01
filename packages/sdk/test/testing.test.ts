import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeAggregator, FakeClient, MockFetch } from '../src/testing/index.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('T1 FakeClient', () => {
  it('throws naming the operation when nothing is queued, and answers a queued one', async () => {
    const fake = new FakeClient();
    await expect(fake.servers.list()).rejects.toThrow(/public\.servers\.list/);
    const answer = { data: [{ uuid: 'u1', name: 'web-1' }], current_page: 1, per_page: 25, last_page: 1, total: 1 };
    fake.queue('public.servers.list', MockFetch.envelope(answer));
    const page = await fake.servers.list();
    expect(page.data).toEqual([{ uuid: 'u1', name: 'web-1' }]);
    fake.assertCalled('public.servers.list', { times: 4 }); // the unanswered call is retried twice as a read is
    fake.queue('public.me.view', MockFetch.envelope({ data: { key: {} } }));
    expect(await fake.me()).toEqual({ key: {} });
  });

  it('fails an assertCalled with an error named AssertionError', () => {
    const fake = new FakeClient();
    try {
      fake.assertCalled('public.servers.view');
      throw new Error('should have failed');
    } catch (error) {
      expect((error as Error).name).toBe('AssertionError');
      expect((error as Error).message).toContain('public.servers.view');
    }
    expect(() => fake.assertNotCalled()).not.toThrow();
    expect(() => fake.assertNothingPushed()).not.toThrow();
    expect(() => fake.assertPushed()).toThrow(/none were/);
  });

  it('matches path ids and a where filter, and masks the Authorization it records', async () => {
    const fake = new FakeClient();
    fake.queue('public.servers.view', MockFetch.envelope({ data: { uuid: 'abc' } }));
    await fake.servers.view('abc');
    fake.assertCalled('public.servers.view', { where: (r) => r.url.endsWith('/servers/abc'), times: 1 });
    const headers = fake.mockFetch().requests()[0]?.headers ?? {};
    expect(headers.Authorization).toMatch(/^Bearer wt15ak_…[0-9A-Za-z]{4}$/);
    expect(JSON.stringify(fake.mockFetch().requests())).not.toContain('f'.repeat(64));
  });

  it('answers ingest pushes with an accepted envelope and keeps what was pushed', async () => {
    const fake = new FakeClient();
    const result = await fake.ingest.metrics.push([{ metric: 'a', metric_type: 'count', value: 2 }]);
    expect(result.accepted).toBe(true);
    await fake.ingest.logs.push([{ message: 'hello' }]);
    expect(fake.pushedPoints()).toEqual([{ metric: 'a', metric_type: 'count', value: 2 }]);
    expect(fake.pushedLines()).toEqual([{ message: 'hello' }]);
    fake.assertPushed();
    expect(() => fake.assertNothingPushed()).toThrow(/Expected nothing/);
  });

  it('builds under jsdom (window.document defined) with no ConfigurationError, and never sleeps', async () => {
    vi.stubGlobal('window', { document: {} });
    const fake = new FakeClient();
    fake
      .queue('public.servers.view', MockFetch.problem(503, 'down'))
      .queue('public.servers.view', MockFetch.problem(503, 'down'))
      .queue('public.servers.view', MockFetch.envelope({ data: {} }));
    const started = Date.now();
    await fake.servers.view('x');
    expect(Date.now() - started).toBeLessThan(400);
    fake.assertCalled('public.servers.view', { times: 3 });
  });
});

describe('T2 FakeAggregator', () => {
  it('sends the open bucket to its FakeClient with the system clock', async () => {
    const aggregator = new FakeAggregator({ allowList: { 'orders.created': 'count', depth: 'level' } });
    aggregator.increment('orders.created', 3);
    aggregator.gauge('depth', 7);
    aggregator.assertIncremented('orders.created', 3);
    aggregator.assertGaugeSet('depth', 7);
    const report = await aggregator.flush();
    expect(report).toMatchObject({ bucketsSent: 1, requests: 1 });
    expect(aggregator.client.pushedPoints().map((p) => [p.metric, p.value])).toEqual([
      ['depth', 7],
      ['orders.created', 3],
    ]);
    expect(() => aggregator.assertIncremented('other')).toThrow();
    expect(() => aggregator.assertNothingRecorded()).toThrow();
    expect(() => new FakeAggregator().assertNothingRecorded()).not.toThrow();
  });
});
