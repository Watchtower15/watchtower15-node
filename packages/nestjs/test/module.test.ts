import 'reflect-metadata';
import { Injectable, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { Aggregator, WatchTower15 } from '@watchtower15/sdk';
import { WATCHTOWER15, WATCHTOWER15_AGGREGATOR, WatchTower15Logger, WatchTower15Module } from '../src/index.js';

const METRICS = `wt15ms_${'c'.repeat(64)}`;
const LOGS = `wt15ls_${'d'.repeat(64)}`;

interface Sent {
  url: string;
  headers: Record<string, string>;
  body: { points?: unknown[]; lines?: { message: string; log_level: string }[] } | null;
}

function fetcher(): { fetch: typeof fetch; sent: Sent[] } {
  const sent: Sent[] = [];
  const fake = ((url: unknown, init?: RequestInit): Promise<Response> => {
    const raw = init?.body;
    sent.push({
      url: String(url),
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: raw instanceof Uint8Array ? (JSON.parse(gunzipSync(raw).toString('utf8')) as Sent['body']) : null,
    });
    return Promise.resolve(
      new Response(JSON.stringify({ status: 'success', accepted: true, points: 1, lines: 1, batch_id: 'b', rejected: {}, data: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
  }) as typeof fetch;
  return { fetch: fake, sent };
}

const silent = {
  log: (): void => undefined,
  debug: (): void => undefined,
  info: (): void => undefined,
  warn: (): void => undefined,
  error: (): void => undefined,
};

describe('F1 the module', () => {
  it('forRoot provides the client, the aggregator and the logger by class and by token, the same instances', async () => {
    const { fetch: fake } = fetcher();
    const module = await Test.createTestingModule({
      imports: [
        WatchTower15Module.forRoot({
          metricsToken: METRICS,
          logsToken: LOGS,
          fetch: fake,
          metrics: { allowList: { 'orders.created': 'count' } },
          logs: { inner: silent },
        }),
      ],
    }).compile();
    const client = module.get(WatchTower15);
    expect(client).toBeInstanceOf(WatchTower15);
    expect(module.get(WATCHTOWER15)).toBe(client);
    const aggregator = module.get(Aggregator);
    expect(aggregator).toBeInstanceOf(Aggregator);
    expect(module.get(WATCHTOWER15_AGGREGATOR)).toBe(aggregator);
    expect(module.get(WatchTower15Logger)).toBeInstanceOf(WatchTower15Logger);
    expect(aggregator.configProblems).toEqual([]);
    await module.close();
  });

  it('forRootAsync reads its options from a ConfigService', async () => {
    @Injectable()
    class ConfigService {
      get(name: string): string {
        return { WT15_METRICS: METRICS }[name] ?? '';
      }
    }
    @Module({ providers: [ConfigService], exports: [ConfigService] })
    class ConfigModule {}
    const { fetch: fake, sent } = fetcher();
    const module = await Test.createTestingModule({
      imports: [
        WatchTower15Module.forRootAsync({
          imports: [ConfigModule],
          inject: [ConfigService],
          useFactory: (config: ConfigService) => ({
            metricsToken: config.get('WT15_METRICS'),
            fetch: fake,
            metrics: { allowList: { 'orders.created': 'count' } },
            logs: { inner: silent },
          }),
        }),
      ],
    }).compile();
    const aggregator = module.get<Aggregator>(WATCHTOWER15_AGGREGATOR);
    aggregator.increment('orders.created');
    const report = await aggregator.flush({ final: true });
    expect(report).toMatchObject({ requests: 1, bucketsSent: 1 });
    expect(sent[0]?.headers.Authorization).toBe(`Bearer ${METRICS}`);
    await module.close();
  });

  it('names its framework in the User-Agent', async () => {
    const { fetch: fake, sent } = fetcher();
    const module = await Test.createTestingModule({
      imports: [WatchTower15Module.forRoot({ fetch: fake, metricsToken: METRICS, logs: { inner: silent } })],
    }).compile();
    await module.get(WatchTower15).ingest.metrics.push([{ metric: 'a', metric_type: 'count', value: 1 }]);
    await module.close();
    expect(sent[0]?.headers['User-Agent']).toMatch(/^watchtower15-node\/\S+ node\/\d+\.\d+ nestjs\/\d+\.\d+\.\d+/);
  });

  it('flushes the aggregator and the logger at application shutdown', async () => {
    const { fetch: fake, sent } = fetcher();
    @Module({
      imports: [
        WatchTower15Module.forRoot({
          metricsToken: METRICS,
          logsToken: LOGS,
          fetch: fake,
          metrics: { allowList: { 'orders.created': 'count' } },
          logs: { inner: silent, stream: 'api' },
        }),
      ],
    })
    class AppModule {}
    const app = await NestFactory.createApplicationContext(AppModule, { logger: false });
    app.enableShutdownHooks();
    app.get<Aggregator>(WATCHTOWER15_AGGREGATOR).increment('orders.created');
    app.get(WatchTower15Logger).log('hello', 'Ctx');
    const started = Date.now();
    await app.close();
    expect(Date.now() - started).toBeLessThan(10_000);
    const metrics = sent.filter((s) => s.url.includes('/metric-sources/'));
    const logs = sent.filter((s) => s.url.includes('/log-sources/'));
    expect(metrics).toHaveLength(1);
    expect(logs).toHaveLength(1);
    expect(logs[0]?.body?.lines?.[0]).toMatchObject({ log_level: 'info', message: 'hello\nCtx' });
  });

  it('with no metrics options the aggregator is still provided, empty: an increment is counted not_allowed and nothing is sent', async () => {
    for (const make of [() => WatchTower15Module.forRoot({}), () => WatchTower15Module.forRootAsync({ useFactory: () => ({}) })]) {
      const { fetch: fake, sent } = fetcher();
      const module = await Test.createTestingModule({ imports: [make()] })
        .overrideProvider(WatchTower15)
        .useValue(new WatchTower15({ fetch: fake, metricsToken: METRICS }))
        .compile();
      const aggregator = module.get<Aggregator>(WATCHTOWER15_AGGREGATOR);
      aggregator.increment('orders.created');
      const report = await aggregator.flush({ final: true });
      expect(report.errors).toEqual({ not_allowed: 1 });
      expect(sent).toHaveLength(0);
      await module.close();
    }
  });
});

describe('F2 a bad API key', () => {
  it('keeps counting and flushing with a good metrics token', async () => {
    const { fetch: fake, sent } = fetcher();
    const module = await Test.createTestingModule({
      imports: [
        WatchTower15Module.forRoot({
          apiKey: 'wt15ak_not-a-real-key',
          metricsToken: METRICS,
          fetch: fake,
          metrics: { allowList: { 'orders.created': 'count' } },
          logs: { inner: silent },
        }),
      ],
    }).compile();
    const aggregator = module.get<Aggregator>(WATCHTOWER15_AGGREGATOR);
    aggregator.increment('orders.created', 2);
    expect(await aggregator.flush({ final: true })).toMatchObject({ requests: 1, bucketsSent: 1, stopReason: null });
    expect(sent.filter((s) => s.url.includes('/metric-sources/'))).toHaveLength(1);
    await expect(module.get(WatchTower15).me()).rejects.toThrow(/needs the API key/);
    await module.close();
  });
});

describe('D23 forTesting', () => {
  it('binds the fakes under the classes and the tokens', async () => {
    const { WatchTower15Module: Testing } = await import('../src/testing.js');
    const { FakeAggregator, FakeClient } = await import('../src/testing.js');
    const module = await Test.createTestingModule({ imports: [Testing.forTesting()] }).compile();
    const client = module.get(WatchTower15);
    const aggregator = module.get(Aggregator);
    expect(client).toBeInstanceOf(FakeClient);
    expect(aggregator).toBeInstanceOf(FakeAggregator);
    expect(module.get(WATCHTOWER15)).toBe(client);
    expect(module.get(WATCHTOWER15_AGGREGATOR)).toBe(aggregator);
    (aggregator as InstanceType<typeof FakeAggregator>).increment('x');
    (aggregator as InstanceType<typeof FakeAggregator>).assertIncremented('x');
    await module.close();
  });
});
