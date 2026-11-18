import { Global, Module } from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import { Aggregator, WatchTower15 } from '@watchtower15/sdk';
import { FakeAggregator, FakeClient } from '@watchtower15/sdk/testing';
import { WatchTower15Logger } from './logger.js';
import { WatchTower15Module as RealModule } from './module.js';
import { WATCHTOWER15, WATCHTOWER15_AGGREGATOR } from './tokens.js';

/**
 * The module of `@watchtower15/nestjs`, plus `forTesting()` (D23): it binds the fakes of `@watchtower15/sdk/testing` under the same classes and tokens, so
 * the code under test is handed a `FakeClient` and a `FakeAggregator`, and nothing reaches a host.
 */
@Global()
@Module({})
export class WatchTower15Module extends RealModule {
  static forTesting(): DynamicModule {
    const client = new FakeClient();
    const aggregator = new FakeAggregator({ client });
    const logger = new WatchTower15Logger(
      { client, flushIntervalMs: false },
      { log: () => undefined, error: () => undefined, warn: () => undefined },
    );
    return {
      module: WatchTower15Module,
      global: true,
      providers: [
        { provide: WatchTower15, useValue: client },
        { provide: WATCHTOWER15, useExisting: WatchTower15 },
        { provide: Aggregator, useValue: aggregator },
        { provide: WATCHTOWER15_AGGREGATOR, useExisting: Aggregator },
        { provide: WatchTower15Logger, useValue: logger },
      ],
      exports: [WatchTower15, WATCHTOWER15, Aggregator, WATCHTOWER15_AGGREGATOR, WatchTower15Logger],
    };
  }
}

export { AssertionError, FakeAggregator, FakeClient, MockFetch } from '@watchtower15/sdk/testing';
