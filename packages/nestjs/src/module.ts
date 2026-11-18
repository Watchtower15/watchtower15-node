import { createRequire } from 'node:module';
import { Global, Inject, Module } from '@nestjs/common';
import type {
  DynamicModule,
  FactoryProvider,
  InjectionToken,
  LoggerService,
  OnApplicationShutdown,
  OptionalFactoryDependency,
  Provider,
} from '@nestjs/common';
import { Aggregator, ConfigurationError, WatchTower15 } from '@watchtower15/sdk';
import type { AggregatorOptions, ClientOptions } from '@watchtower15/sdk';
import { WatchTower15Logger } from './logger.js';
import { WATCHTOWER15, WATCHTOWER15_AGGREGATOR, WATCHTOWER15_OPTIONS } from './tokens.js';

/** What `WatchTower15Module.forRoot()` takes (D22): the client's options, and the aggregator's and the logger's. */
export interface WatchTower15ModuleOptions extends ClientOptions {
  /** The aggregator: always behind an allow-list; without `allowList` it is empty, so every key is counted `not_allowed` and nothing is sent. */
  metrics?: Omit<AggregatorOptions, 'client'>;
  /** The Nest logger that ships to WatchTower15. */
  logs?: { stream?: string; name?: string; batchSize?: number; flushIntervalMs?: number | false; inner?: LoggerService };
}

/** What `WatchTower15Module.forRootAsync()` takes. */
export interface WatchTower15ModuleAsyncOptions {
  imports?: DynamicModule['imports'];
  inject?: (InjectionToken | OptionalFactoryDependency)[];
  useFactory: (...args: never[]) => Promise<WatchTower15ModuleOptions> | WatchTower15ModuleOptions;
}

const SHUTDOWN_MS = 10_000;

function nestVersion(): string {
  try {
    const manifest = createRequire(import.meta.url)('@nestjs/core/package.json') as { version?: unknown };
    return typeof manifest.version === 'string' && /^[0-9A-Za-z.+-]+$/.test(manifest.version) ? manifest.version : '0';
  } catch {
    return '0';
  }
}

function clientOptions(options: WatchTower15ModuleOptions): ClientOptions {
  const { metrics: _metrics, logs: _logs, ...rest } = options;
  void _metrics;
  void _logs;
  return rest;
}

/** The main client: from the options, else the environment. A bad API key does not stop the module: the client is built without it, so only `/v1` calls refuse. */
function makeClient(options: WatchTower15ModuleOptions): WatchTower15 {
  let client: WatchTower15;
  try {
    client = WatchTower15.fromEnvironment(clientOptions(options));
  } catch (error) {
    if (!(error instanceof ConfigurationError) || error.option !== 'apiKey') throw error;
    client = WatchTower15.fromEnvironment({ ...clientOptions(options), apiKey: '' });
  }
  client.useFramework('nestjs', nestVersion());
  return client;
}

/** A client holding one credential, so a bad one of another kind never stops it: the aggregator's own (the metrics token alone). */
function makeAloneClient(options: WatchTower15ModuleOptions, keep: 'logsToken' | 'metricsToken'): WatchTower15 {
  const base = clientOptions(options);
  const blank: ClientOptions = {
    apiKey: '',
    metricsToken: keep === 'metricsToken' ? base.metricsToken : '',
    logsToken: keep === 'logsToken' ? base.logsToken : '',
  };
  if (keep === 'metricsToken' && typeof base.metricsToken === 'undefined') delete blank.metricsToken;
  if (keep === 'logsToken' && typeof base.logsToken === 'undefined') delete blank.logsToken;
  return WatchTower15.fromEnvironment({ ...base, ...blank });
}

function makeAggregator(options: WatchTower15ModuleOptions): Aggregator {
  return new Aggregator({ allowList: {}, ...options.metrics, client: makeAloneClient(options, 'metricsToken') });
}

function makeLogger(options: WatchTower15ModuleOptions): WatchTower15Logger {
  const { inner, ...logs } = options.logs ?? {};
  return new WatchTower15Logger({ ...logs, client: makeAloneClient(options, 'logsToken') }, inner);
}

/** Closes the aggregator and the logger on `onApplicationShutdown`, within 10 s (the docs say `app.enableShutdownHooks()`). */
class WatchTower15Lifecycle implements OnApplicationShutdown {
  readonly #aggregator: Aggregator;
  readonly #logger: WatchTower15Logger;

  constructor(@Inject(WATCHTOWER15_AGGREGATOR) aggregator: Aggregator, @Inject(WatchTower15Logger) logger: WatchTower15Logger) {
    this.#aggregator = aggregator;
    this.#logger = logger;
  }

  async onApplicationShutdown(): Promise<void> {
    await Promise.allSettled([this.#aggregator.close({ timeoutMs: SHUTDOWN_MS }), this.#logger.close({ timeoutMs: SHUTDOWN_MS })]);
  }
}

function providers(optionsProvider: Provider): Provider[] {
  const factory = <T>(make: (o: WatchTower15ModuleOptions) => T): Pick<FactoryProvider<T>, 'inject' | 'useFactory'> => ({
    inject: [WATCHTOWER15_OPTIONS],
    useFactory: (o: WatchTower15ModuleOptions): T => make(o),
  });
  return [
    optionsProvider,
    { provide: WatchTower15, ...factory(makeClient) },
    { provide: WATCHTOWER15, useExisting: WatchTower15 },
    { provide: Aggregator, ...factory(makeAggregator) },
    { provide: WATCHTOWER15_AGGREGATOR, useExisting: Aggregator },
    { provide: WatchTower15Logger, ...factory(makeLogger) },
    { provide: WatchTower15Lifecycle, useClass: WatchTower15Lifecycle },
  ];
}

const EXPORTS = [WatchTower15, WATCHTOWER15, Aggregator, WATCHTOWER15_AGGREGATOR, WatchTower15Logger];

/**
 * The NestJS module (D22), global: `forRoot(options)` and `forRootAsync({ imports, inject, useFactory })` provide `WatchTower15`, `Aggregator` and
 * `WatchTower15Logger`, each under its class and under an exported `Symbol.for` token. `app.enableShutdownHooks()` lets the module flush at shutdown.
 */
@Global()
@Module({})
export class WatchTower15Module {
  static forRoot(options: WatchTower15ModuleOptions = {}): DynamicModule {
    return {
      module: WatchTower15Module,
      global: true,
      providers: providers({ provide: WATCHTOWER15_OPTIONS, useValue: options }),
      exports: EXPORTS,
    };
  }

  static forRootAsync(options: WatchTower15ModuleAsyncOptions): DynamicModule {
    return {
      module: WatchTower15Module,
      global: true,
      imports: options.imports ?? [],
      providers: providers({ provide: WATCHTOWER15_OPTIONS, useFactory: options.useFactory, inject: options.inject ?? [] }),
      exports: EXPORTS,
    };
  }
}
