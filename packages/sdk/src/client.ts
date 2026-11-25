import { OperationsRunner } from './api/operations.js';
import { IngestServices } from './ingest/publish.js';
import type { RequestOptions, WriteRequestOptions } from './api/types.js';
import type { APIPromise } from './http/api-promise.js';
import type { MeView } from './generated/models/MeView.js';
import { systemClock } from './core/clock.js';
import type { Clock } from './core/clock.js';
import { ConfigurationError } from './core/errors.js';
import { silentLogger } from './core/logger.js';
import type { ClientLogger } from './core/logger.js';
import {
  DEFAULT_API_URL,
  DEFAULT_INGEST_URL,
  DEFAULT_MAX_RETRIES,
  DEFAULT_TIMEOUT_MS,
  ENVIRONMENT,
  OPTION_NAMES,
  checkAppInfo,
  checkMaxRetries,
  checkTimeout,
  clockOf,
  credential,
  refuseUnknownOptions,
} from './core/options.js';
import type { ClientOptions } from './core/options.js';
import { maskedSecret, storeSecrets } from './core/secrets.js';
import type { MetricsTokenProvider } from './core/secrets.js';
import { checkBaseUrl } from './core/url.js';
import { createResources } from './generated/resources.js';
import { Sender } from './http/sender.js';
import { noteDeprecation } from './core/deprecation.js';
import { userAgentFor } from './core/user-agent.js';
import type { Resources } from './generated/resources.js';

/** What a client holds besides its credentials: read by the sender and the publishers, never part of the client's own properties. */
export interface ClientState {
  readonly apiUrl: string;
  readonly ingestUrl: string;
  readonly timeout: number;
  readonly maxRetries: number;
  readonly appInfo: string | null;
  readonly fetch: typeof fetch | undefined;
  readonly logger: ClientLogger;
  readonly clock: Clock;
  /** `name/version` of the framework an integration named with `useFramework()`, or `null`. */
  framework: string | null;
  /** The sender every call of this client goes through. */
  readonly sender: Sender;
}

/** One map of client states per process, on `globalThis`, so an `Aggregator` of one build reads a client built by the other (D2, the dual-package hazard). */
const STATES_KEY = Symbol.for('watchtower15.clients');
const states: WeakMap<object, ClientState> = (() => {
  const holder = globalThis as unknown as Record<symbol, WeakMap<object, ClientState> | undefined>;
  let found = holder[STATES_KEY];
  if (found === undefined) {
    found = new WeakMap<object, ClientState>();
    Object.defineProperty(globalThis, STATES_KEY, { value: found, enumerable: false, writable: false, configurable: false });
  }
  return found;
})();
const runners = new WeakMap<object, OperationsRunner>();

function runnerOf(client: object): OperationsRunner {
  const runner = runners.get(client);
  if (runner === undefined) throw new ConfigurationError('This is not a WatchTower15 client.');
  return runner;
}

/** The state of a client, for the SDK's own modules. */
export function stateOf(client: object): ClientState {
  const state = states.get(client);
  if (state === undefined) {
    throw new ConfigurationError('This is not a WatchTower15 client.');
  }
  return state;
}

function environment(): Record<string, string | undefined> {
  const proc = (globalThis as unknown as { process?: { env?: Record<string, string | undefined> } }).process;
  return proc?.env ?? {};
}

function inBrowser(): boolean {
  const win = (globalThis as unknown as { window?: { document?: unknown } }).window;
  return win?.document !== undefined && win.document !== null;
}

// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging, @typescript-eslint/no-empty-object-type -- every area of Resources is assigned in the constructor from createResources()
export interface WatchTower15 extends Resources {}

/**
 * The WatchTower15 client: three credentials, one transport, typed errors and safe retries (D6). No property of this object holds a credential: they live in a
 * per-process store keyed by the client, so a dump, `JSON.stringify` or `structuredClone` of it shows none.
 */
// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging -- every area of Resources is assigned in the constructor from createResources()
export class WatchTower15 {
  /** The metric and log publishers: `ingest.metrics.push()`, `ingest.metrics.list()` and `ingest.logs.push()`. */
  readonly ingest: IngestServices;

  /**
   * A client from `WT15_API_KEY`, `WT15_METRICS_TOKEN`, `WT15_LOGS_TOKEN`, `WT15_API_URL` and `WT15_INGEST_URL` of `process.env` (the first non-empty after
   * trimming), an override winning. The constructor reads no environment.
   */
  static fromEnvironment(overrides: ClientOptions = {}): WatchTower15 {
    if (typeof overrides !== 'object' || overrides === null) {
      throw new ConfigurationError('`fromEnvironment()` takes an object of options.');
    }
    refuseUnknownOptions(overrides, '`fromEnvironment()`');
    const env = environment();
    const merged: Record<string | symbol, unknown> = {};
    for (const [option, variable] of Object.entries(ENVIRONMENT)) {
      const value = env[variable];
      if (typeof value === 'string' && value.trim() !== '') {
        merged[option] = value;
      }
    }
    for (const name of OPTION_NAMES) {
      const value = (overrides as Record<string, unknown>)[name];
      if (value !== undefined) {
        merged[name] = value;
      }
    }
    for (const symbol of Object.getOwnPropertySymbols(overrides)) {
      merged[symbol] = (overrides as Record<symbol, unknown>)[symbol];
    }
    return new WatchTower15(merged);
  }

  constructor(options: ClientOptions = {}) {
    if (typeof options !== 'object' || options === null) {
      throw new ConfigurationError('The options must be an object.');
    }
    refuseUnknownOptions(options, 'The options');
    if (inBrowser() && options.dangerouslyAllowBrowser !== true) {
      throw new ConfigurationError(
        'This looks like a browser (`window.document` exists): a key in a page is a key published. Use the SDK on a server, or pass `dangerouslyAllowBrowser: true` when it holds no real credential.',
        'dangerouslyAllowBrowser',
      );
    }
    const timeout = options.timeout === undefined ? DEFAULT_TIMEOUT_MS : checkTimeout(options.timeout);
    const maxRetries = options.maxRetries === undefined ? DEFAULT_MAX_RETRIES : checkMaxRetries(options.maxRetries);
    const appInfo = options.appInfo === undefined ? null : checkAppInfo(options.appInfo);
    if (options.fetch !== undefined && typeof options.fetch !== 'function') {
      throw new ConfigurationError('`fetch` must be a function.', 'fetch');
    }
    if (
      options.logger !== undefined &&
      !(
        typeof options.logger === 'object' &&
        options.logger !== null &&
        ['debug', 'info', 'warn', 'error'].every((m) => typeof (options.logger as unknown as Record<string, unknown>)[m] === 'function')
      )
    ) {
      throw new ConfigurationError('`logger` must have `debug`, `info`, `warn` and `error` methods.', 'logger');
    }
    const clock = clockOf(options) ?? systemClock;
    if (typeof clock.now !== 'function' || typeof clock.sleep !== 'function') {
      throw new ConfigurationError('The clock must have `now()` and `sleep()`.');
    }
    const apiKey = credential(options.apiKey, 'apiKey', 'api_key');
    let metricsToken: MetricsTokenProvider | string | null;
    if (typeof options.metricsToken === 'function') {
      metricsToken = options.metricsToken;
    } else {
      metricsToken = credential(options.metricsToken, 'metricsToken', 'metrics_token');
    }
    const logsToken = credential(options.logsToken, 'logsToken', 'logs_token');
    const apiUrl = checkBaseUrl(options.apiUrl ?? DEFAULT_API_URL, 'apiUrl');
    const ingestUrl = checkBaseUrl(options.ingestUrl ?? DEFAULT_INGEST_URL, 'ingestUrl');

    storeSecrets(this, apiKey, metricsToken, logsToken);
    const logger = options.logger ?? silentLogger;
    const state: ClientState = {
      apiUrl,
      ingestUrl,
      timeout,
      maxRetries,
      appInfo,
      fetch: options.fetch,
      logger,
      clock,
      framework: null,
      sender: new Sender({
        handle: this,
        fetch: options.fetch,
        logger,
        clock,
        timeout,
        maxRetries,
        userAgent: (): string => userAgentFor(state.framework, state.appInfo),
        observe: (operation: string, headers: Headers): void => noteDeprecation(operation, headers, logger),
      }),
    };
    states.set(this, state);
    this.ingest = new IngestServices({ sender: state.sender, handle: this, ingestUrl, clock });
    const runner = new OperationsRunner({ sender: state.sender, apiUrl, clock });
    runners.set(this, runner);
    Object.assign(this, createResources(runner));
  }

  /** `GET /v1/me`: the API key's own record, its user and its organisation (`public.me.view`). */
  me(options?: RequestOptions): APIPromise<MeView> {
    return runnerOf(this).call<MeView>('public.me.view', [], undefined, options);
  }

  /**
   * Calls an operation newer than the installed SDK, with the same auth, retries and errors. `method` is GET, POST, PUT, PATCH or DELETE; `path` is relative
   * to `/v1` (`/servers/{server_uuid}/ports`), its `{name}` placeholders filled from `params`; the rest of `params` goes in the query (GET, DELETE) or a JSON
   * body (POST, PUT, PATCH). A POST, PUT or DELETE carries an `Idempotency-Key` (yours, or one made for the call and kept across its retries) and is retried
   * as an idempotent write. Returns the decoded envelope (`data`, and on a page list `current_page`, `per_page`, `last_page`, `total` and `meta`, on a time list
   * `next_cursor`, `total` and `meta`); a 204 answers `{ data: null }`.
   *
   * @throws ConfigurationError before anything is sent, for a method, path or placeholder it will not use
   */
  request(
    method: string,
    path: string,
    params?: Record<string, unknown>,
    options?: RequestOptions | WriteRequestOptions,
  ): APIPromise<Record<string, unknown>> {
    return runnerOf(this).request(method, path, params, options);
  }

  /**
   * An integration names its framework once, so the `User-Agent` says so (`nestjs/12.0.0`). Internal: for `@watchtower15/nestjs` and its like.
   *
   * @internal
   * @throws ConfigurationError when the name or version has an invalid form, or a framework was already named
   */
  useFramework(name: string, version: string): void {
    const state = stateOf(this);
    if (state.framework !== null) {
      throw new ConfigurationError('The framework is already set.', 'framework');
    }
    if (!/^[a-z0-9-]+$/.test(name) || !/^[0-9A-Za-z.+-]+$/.test(version)) {
      throw new ConfigurationError('The framework name or version has an invalid form.', 'framework');
    }
    state.framework = `${name}/${version}`;
  }

  /** What a dump of the client shows: each credential masked, the settings as they are. */
  toJSON(): Record<string, unknown> {
    const state = stateOf(this);
    return {
      apiKey: maskedSecret(this, 'api'),
      metricsToken: maskedSecret(this, 'metrics'),
      logsToken: maskedSecret(this, 'logs'),
      apiUrl: state.apiUrl,
      ingestUrl: state.ingestUrl,
      timeout: state.timeout,
      maxRetries: state.maxRetries,
      appInfo: state.appInfo,
    };
  }
}

// `util.inspect` shows the masked form, never a credential (D6). Not a declared member: it is no public API.
Object.defineProperty(WatchTower15.prototype, Symbol.for('nodejs.util.inspect.custom'), {
  value: function inspectWatchTower15(this: WatchTower15): Record<string, unknown> {
    return { WatchTower15: this.toJSON() };
  },
  enumerable: false,
});

export default WatchTower15;
