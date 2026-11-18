import { stateOf } from '../client.js';
import type { WatchTower15 } from '../client.js';
import { addExitHook } from '../core/exit-hooks.js';
import { clockOf } from '../core/options.js';
import type { ClientLogger } from '../core/logger.js';
import { HOUSE } from '../generated/house.js';
import { randomHex } from '../ingest/utf8.js';
import { Flusher } from './flusher.js';
import { FlushReport } from './report.js';
import { MemoryStore } from './store.js';

/** What `new Aggregator({...})` takes (D17). */
export interface AggregatorOptions {
  /** The client whose metrics token the flushes send with (a string or a function, resolved only when a flush sends). */
  client: WatchTower15;
  /** The metric keys this aggregator may count, each with its type; a key not listed is counted `not_allowed` and nothing is stored. Off when absent. */
  allowList?: Readonly<Record<string, 'count' | 'level'>>;
  /** A count key incremented once in the current bucket by each flush, a sign of life. */
  heartbeat?: string;
  /** `false` stores and sends nothing. */
  enabled?: boolean;
  /** How many closed buckets are kept before the oldest are dropped: 2 to 1440; 60 when absent. */
  maxBuckets?: number;
  /** How many requests one flush may send: 1 to 60; 10 when absent. */
  maxRequests?: number;
  /** The time limit of one request in milliseconds: 500 to 10000; 3000 when absent. */
  timeout?: number;
  /** How often the timer looks for a closed bucket, in milliseconds; 10000 when absent; `false` turns the timer off. */
  flushIntervalMs?: number | false;
  /** Where a flush that needs attention logs; the client's logger when absent. */
  logger?: ClientLogger;
}

const KEY = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const GRACE_SECONDS = HOUSE.aggregator.close_grace_s;
const AGG = HOUSE.aggregator;

function clamp(value: number | undefined, fallback: number, [min, max]: readonly [number, number]): number {
  const n = value ?? fallback;
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
}

function validKey(key: unknown): boolean {
  return typeof key === 'string' && key.length <= 100 && KEY.test(key);
}

/**
 * Counts and gauges in memory and sends them as custom metrics (D17): `increment()` and `gauge()` cost microseconds, never throw and never send; the
 * closed buckets go out in a `flush()`. One in-memory store per aggregator, per process.
 */
export class Aggregator {
  readonly #enabled: boolean;
  readonly #configProblems: readonly string[];
  readonly #allow: Readonly<Record<string, 'count' | 'level'>> | null;
  readonly #heartbeat: string | null;
  readonly #store: MemoryStore;
  readonly #flusher: Flusher;
  readonly #clock: ReturnType<typeof stateOf>['clock'];
  readonly #ttlBuckets: number;
  readonly #flushIntervalMs: number | false;
  #timer: unknown = null;
  #closed = false;
  #exitHook: (() => void) | null = null;

  constructor(options: AggregatorOptions) {
    const state = stateOf(options.client);
    this.#clock = clockOf(options) ?? state.clock;
    this.#enabled = options.enabled ?? true;
    const maxBuckets = Math.trunc(clamp(options.maxBuckets, AGG.max_buckets, AGG.max_buckets_clamp));
    const maxRequests = Math.trunc(clamp(options.maxRequests, AGG.max_requests, AGG.max_requests_clamp));
    const timeout = clamp(options.timeout, AGG.timeout_s * 1000, [500, 10_000]);
    const interval = options.flushIntervalMs;
    this.#flushIntervalMs =
      interval === false ? false : typeof interval === 'number' && Number.isFinite(interval) && interval > 0 ? interval : 10_000;
    this.#ttlBuckets = maxBuckets;
    const problems: string[] = [];
    let allow: Record<string, 'count' | 'level'> | null = null;
    if (options.allowList !== undefined) {
      allow = {};
      for (const [key, type] of Object.entries(options.allowList)) {
        if (!validKey(key)) {
          problems.push(`allow-list entry \`${key}\` has an invalid key and is disabled`);
          continue;
        }
        if (type !== 'count' && type !== 'level') {
          problems.push(`allow-list entry \`${key}\` has a type that is not count or level and is disabled`);
          continue;
        }
        allow[key] = type;
      }
    }
    this.#allow = allow;
    let heartbeat: string | null = options.heartbeat ?? null;
    if (heartbeat !== null && !validKey(heartbeat)) {
      problems.push(`the heartbeat key \`${heartbeat}\` is invalid and the heartbeat is disabled`);
      heartbeat = null;
    }
    this.#heartbeat = heartbeat;
    this.#configProblems = problems;
    this.#store = new MemoryStore(randomHex(16));
    this.#flusher = new Flusher({
      client: options.client,
      publisher: options.client.ingest.metrics,
      store: this.#store,
      clock: this.#clock,
      allowList: this.#allow,
      heartbeat: this.#heartbeat,
      configProblems: this.#configProblems,
      enabled: this.#enabled,
      maxBuckets,
      maxRequests,
      timeout,
      deadlineSeconds: AGG.deadline_s,
      logger: options.logger ?? state.logger,
    });
  }

  /** Whether this aggregator counts and sends at all. */
  get enabled(): boolean {
    return this.#enabled;
  }

  /** What was wrong with the allow-list and the heartbeat key at construction; the first `FlushReport` carries the same list. */
  get configProblems(): readonly string[] {
    return this.#configProblems;
  }

  /** Counts `by` (a whole number, 1 when absent) for `key` in the current minute. Never throws: a bad call is counted by reason in the next report. */
  increment(key: string, by = 1): void {
    if (!this.#enabled) return;
    try {
      if (!validKey(key)) return void this.#store.count('invalid_key');
      if (typeof by !== 'number' || !Number.isInteger(by)) return void this.#store.count('invalid_value');
      if (by < 0) return void this.#store.count('negative_count');
      if (by === 0) return;
      if (!this.#allowed(key, 'count')) return void this.#store.count('not_allowed');
      const bucket = this.#bucketNow();
      this.#store.increment(bucket, key, by);
      this.#checkLate(bucket);
      this.#arm();
    } catch {
      this.#store.count('store');
    }
  }

  /** Sets the level of `key` for the current minute (the last value of the minute is the one sent). Never throws. */
  gauge(key: string, value: number): void {
    if (!this.#enabled) return;
    try {
      if (!validKey(key)) return void this.#store.count('invalid_key');
      if (typeof value !== 'number' || !Number.isFinite(value)) return void this.#store.count('invalid_value');
      if (!this.#allowed(key, 'level')) return void this.#store.count('not_allowed');
      const bucket = this.#bucketNow();
      this.#store.setLevel(bucket, key, value);
      this.#checkLate(bucket);
      this.#arm();
    } catch {
      this.#store.count('store');
    }
  }

  /** Sends the closed buckets; `{ final: true }` sends the open one too. Resolves to a `FlushReport`, never rejects. */
  async flush(options: { final?: boolean } = {}): Promise<FlushReport> {
    try {
      return await this.#flusher.flush(options.final === true);
    } catch {
      return new FlushReport('flushed', { stopReason: 'internal' });
    }
  }

  /** Flushes at most once a minute: a `FlushReport` when it flushed, `null` when this minute's turn was taken. Never rejects. */
  async flushIfDue(): Promise<FlushReport | null> {
    if (!this.#enabled) return this.#flusher.flush();
    try {
      const now = Math.floor(this.#clock.now() / 1000);
      return this.#store.claimOnce(`tick:${Math.floor(now / 60)}`, now, 120) ? await this.flush() : null;
    } catch {
      return new FlushReport('flushed', { stopReason: 'internal' });
    }
  }

  /**
   * Stops the timer and sends every bucket, the open one included, within `timeoutMs` (10000 when absent). Resolves to the `FlushReport` of that final
   * flush and never rejects; when the timeout passes first it resolves to the report of what the flush had sent by then, its stop reason `max_requests`, and
   * the buckets not yet sent are kept.
   */
  async close(options: { timeoutMs?: number } = {}): Promise<FlushReport> {
    try {
      this.#closed = true;
      this.#disarm();
      const timeoutMs = typeof options.timeoutMs === 'number' && options.timeoutMs >= 0 ? options.timeoutMs : 10_000;
      const flushed = this.flush({ final: true });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), timeoutMs);
      });
      const outcome = await Promise.race([flushed, late]);
      clearTimeout(timer);
      if (outcome !== 'timeout') return outcome;
      const run = this.#flusher.current;
      if (run === null) return await flushed;
      run.controller.abort();
      return this.#flusher.snapshot(run, 'max_requests');
    } catch {
      return new FlushReport('flushed', { stopReason: 'internal' });
    }
  }

  /** @internal This aggregator's instance id (16 random bytes, hex): part of every frozen key. */
  get instanceId(): string {
    return this.#store.instanceId;
  }

  /** @internal The flusher, for the lifecycle of row 6.2. */
  get flusher(): Flusher {
    return this.#flusher;
  }

  /** @internal The interval of the timer, for the lifecycle of row 6.2. */
  get flushIntervalMs(): number | false {
    return this.#flushIntervalMs;
  }

  /** @internal The buckets kept, for the lifecycle of row 6.2. */
  get maxBuckets(): number {
    return this.#ttlBuckets;
  }

  /** @internal The clock this aggregator reads, for the lifecycle of row 6.2. */
  get clock(): ReturnType<typeof stateOf>['clock'] {
    return this.#clock;
  }

  /** What a dump shows: the settings, never the client and so never a credential, masked or not. */
  toJSON(): Record<string, unknown> {
    return { enabled: this.#enabled, heartbeat: this.#heartbeat, allowList: this.#allow, configProblems: this.#configProblems };
  }

  /** The first `increment()` or `gauge()` starts the flush timer and the `beforeExit` hook; construction starts neither. */
  #arm(): void {
    if (this.#closed) return;
    if (this.#timer === null && this.#flushIntervalMs !== false) {
      const timer: unknown = setInterval(() => void this.flushIfDue(), this.#flushIntervalMs);
      (timer as { unref?: () => void }).unref?.();
      this.#timer = timer;
    }
    this.#exitHook ??= addExitHook(() => this.flush({ final: true }));
  }

  #disarm(): void {
    if (this.#timer !== null) {
      clearInterval(this.#timer as Parameters<typeof clearInterval>[0]);
      this.#timer = null;
    }
    this.#exitHook?.();
  }

  #bucketNow(): number {
    return Math.floor(this.#clock.now() / 60_000);
  }

  #allowed(key: string, type: 'count' | 'level'): boolean {
    if (this.#allow === null) return true;
    if (type === 'count' && key === this.#heartbeat) return true;
    return this.#allow[key] === type;
  }

  #checkLate(bucket: number): void {
    if (this.#clock.now() / 1000 >= (bucket + 1) * 60 + GRACE_SECONDS) this.#store.count('late_write');
  }
}

Object.defineProperty(Aggregator.prototype, Symbol.for('nodejs.util.inspect.custom'), {
  value: function inspectAggregator(this: Aggregator): Record<string, unknown> {
    return { Aggregator: this.toJSON() };
  },
  enumerable: false,
});
