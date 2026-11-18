import type { WatchTower15 } from '../client.js';
import { stateOf } from '../client.js';
import { systemClock } from '../core/clock.js';
import type { Clock } from '../core/clock.js';
import {
  APIConnectionError,
  APIError,
  ConfigurationError,
  InvalidPayloadError,
  LogVolumeLimitError,
  RateLimitError,
  UnexpectedResponseError,
} from '../core/errors.js';
import { addExitHook } from '../core/exit-hooks.js';
import type { ClientLogger } from '../core/logger.js';
import { clockOf } from '../core/options.js';
import { getFixedSecret } from '../core/secrets.js';
import { HOUSE } from '../generated/house.js';
import { sha256Hex } from '../ingest/utf8.js';
import { clearBreaker, lastReported, markReported, openBreaker, readBreaker } from './breaker.js';

/** One line to ship: what the logs API takes, and nothing about where it came from. */
export interface LogLineInput {
  message: string;
  logged_at?: Date | number | string;
  log_level?: string;
  stream_name?: string;
  raw_line?: string;
  [extra: string]: unknown;
}

/** What a flush did: the lines sent, the lines not sent by reason, and the report lines it wrote. */
export interface ShipResult {
  linesSent: number;
  notSent: Record<string, number>;
  reports: string[];
}

/** What `new LogShipper({...})` takes (D19). */
export interface LogShipperOptions {
  /** The client whose logs token the batches go with, or a function returning it when first needed (a pino worker builds its own). */
  client: WatchTower15 | (() => WatchTower15);
  /** Lines in a batch: 100 when absent. A batch is one `ingest.logs.push()`. */
  batchSize?: number;
  /** How often the timer ships what is queued, in milliseconds: 1000 when absent; `false` turns the timer off. */
  flushIntervalMs?: number | false;
  /** Where a report of lines not sent goes (`wt15_report: true` is on its record); none by default. */
  selfLogger?: ClientLogger | (() => ClientLogger | null) | null;
}

const QUEUE_LIMIT = 10_000;
const HOUR_MS = 3_600_000;
const HOLD_MS = 60_000;
const PROBE_MS = 10_000;
const STREAM = /^[A-Za-z0-9._/@:+-]{1,255}$/;
const LOGS = HOUSE.logs;

/**
 * Ships log lines (D19): a bounded queue of 10,000 lines (past it `overflow`), batches of `batchSize` or every `flushIntervalMs`, each batch one
 * `ingest.logs.push()` with `timeout` 3,000 ms, `maxRetries` 1, `maxRetryWait` 2,000 ms and no caller key; the stream name kept only when it matches; a blank
 * message dropped; the breaker per process and token hash (the volume stop, a 60 s hold, a throttle hold, a 10 s probe); at most one report per flush to the
 * `selfLogger`, standing reasons at most hourly. `flush()` never rejects.
 */
export class LogShipper {
  readonly #options: LogShipperOptions;
  readonly #clock: Clock;
  readonly #batchSize: number;
  readonly #queue: LogLineInput[] = [];
  #overflow = 0;
  #timer: unknown = null;
  #exitHook: (() => void) | null = null;
  #flushing: Promise<ShipResult> | null = null;
  #reporting = false;
  #closed = false;

  constructor(options: LogShipperOptions) {
    this.#options = options;
    const client = typeof options.client === 'function' ? null : options.client;
    this.#clock = clockOf(options) ?? (client === null ? systemClock : stateOf(client).clock);
    this.#batchSize = typeof options.batchSize === 'number' && options.batchSize >= 1 ? Math.floor(options.batchSize) : 100;
  }

  /** How many lines wait in the queue. */
  get queued(): number {
    return this.#queue.length;
  }

  /**
   * Queues a line. Never throws, and never blocks: a full queue counts `overflow`; a record that is a report of this shipper's own, or logged while one is
   * written, is dropped, so the shipper never recurses (L2). The first line starts the timer.
   */
  push(line: LogLineInput): void {
    try {
      if (this.#reporting || this.#closed || (line as { wt15_report?: unknown }).wt15_report !== undefined) return;
      if (this.#queue.length >= QUEUE_LIMIT) {
        this.#overflow += 1;
        return;
      }
      this.#queue.push(line);
      this.#arm();
      if (this.#queue.length >= this.#batchSize) void this.flush();
    } catch {
      // a shipper never throws into the application
    }
  }

  /** Ships what is queued, in batches. Never rejects. */
  flush(): Promise<ShipResult> {
    if (this.#flushing !== null) {
      return this.#flushing.then(() =>
        this.#queue.length > 0 || this.#overflow > 0 ? this.flush() : { linesSent: 0, notSent: {}, reports: [] },
      );
    }
    const run = this.#run().finally(() => {
      this.#flushing = null;
    });
    this.#flushing = run;
    return run;
  }

  /** Stops the timer and ships what is queued within `timeoutMs` (10000 when absent); resolves to the result so far when the timeout passes first. */
  async close(options: { timeoutMs?: number } = {}): Promise<ShipResult> {
    this.#closed = true;
    if (this.#timer !== null) {
      clearInterval(this.#timer as Parameters<typeof clearInterval>[0]);
      this.#timer = null;
    }
    this.#exitHook?.();
    const timeoutMs = typeof options.timeoutMs === 'number' && options.timeoutMs >= 0 ? options.timeoutMs : 10_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<ShipResult>((resolve) => {
      timer = setTimeout(() => resolve({ linesSent: 0, notSent: {}, reports: [] }), timeoutMs);
    });
    const result = await Promise.race([this.#drain(), late]);
    clearTimeout(timer);
    return result;
  }

  async #drain(): Promise<ShipResult> {
    const total: ShipResult = { linesSent: 0, notSent: {}, reports: [] };
    while (this.#queue.length > 0 || this.#overflow > 0 || this.#flushing !== null) {
      const part = await this.flush();
      total.linesSent += part.linesSent;
      for (const [reason, n] of Object.entries(part.notSent)) total.notSent[reason] = (total.notSent[reason] ?? 0) + n;
      total.reports.push(...part.reports);
      if (part.linesSent === 0 && Object.keys(part.notSent).length === 0 && this.#queue.length === 0) break;
    }
    return total;
  }

  #arm(): void {
    const interval = this.#options.flushIntervalMs;
    if (this.#timer === null && interval !== false) {
      const every = typeof interval === 'number' && interval > 0 ? interval : 1000;
      const timer: unknown = setInterval(() => void this.flush(), every);
      (timer as { unref?: () => void }).unref?.();
      this.#timer = timer;
    }
    this.#exitHook ??= addExitHook(() => this.flush());
  }

  async #run(): Promise<ShipResult> {
    const lines = this.#queue.splice(0, this.#queue.length);
    const overflow = this.#overflow;
    this.#overflow = 0;
    const counts: Record<string, number> = {};
    const standing = new Set<string>();
    const state: { untilMs: number | null; key: string; sent: number } = { untilMs: null, key: 'none', sent: 0 };
    try {
      for (let at = 0; at < Math.max(lines.length, 1) && lines.length > 0; at += this.#batchSize) {
        await this.#ship(lines.slice(at, at + this.#batchSize), counts, standing, state);
      }
    } catch {
      add(counts, 'internal', lines.length - state.sent - sum(counts));
    }
    if (overflow > 0) counts.overflow = (counts.overflow ?? 0) + overflow;
    const reports = this.#report(counts, standing, state.untilMs, state.key);
    return { linesSent: state.sent, notSent: counts, reports };
  }

  async #ship(
    batch: LogLineInput[],
    counts: Record<string, number>,
    standing: Set<string>,
    state: { untilMs: number | null; key: string; sent: number },
  ): Promise<void> {
    let client: WatchTower15;
    try {
      client = typeof this.#options.client === 'function' ? this.#options.client() : this.#options.client;
    } catch (error) {
      if (error instanceof ConfigurationError) {
        add(counts, 'config', batch.length);
        standing.add('config');
        return;
      }
      throw error;
    }
    const token = getFixedSecret(client, 'logs');
    if (token === null) {
      add(counts, 'missing_token', batch.length);
      standing.add('missing_token');
      return;
    }
    const hash = await sha256Hex(token);
    state.key = hash;
    const now = this.#clock.now();
    const entry = readBreaker(hash);
    if (entry !== null && entry.untilMs > now) {
      const reason = entry.reason === 'volume_limit' ? 'volume_limit' : 'held';
      add(counts, reason, batch.length);
      standing.add(reason);
      return;
    }
    const send: Record<string, unknown>[] = [];
    for (const original of batch) {
      if (typeof original.message !== 'string' || original.message.trim() === '') {
        add(counts, 'invalid_payload', 1);
        continue;
      }
      const line: Record<string, unknown> = { ...original };
      if (typeof line.stream_name === 'string' && !STREAM.test(line.stream_name)) delete line.stream_name;
      send.push(line);
    }
    if (send.length === 0) return;
    let probeUntil: number | null = null;
    if (entry !== null) {
      probeUntil = now + PROBE_MS;
      openBreaker(hash, probeUntil, entry.reason);
    }
    let opened = false;
    try {
      const result = await client.ingest.logs.push(send, {
        timeout: LOGS.timeout_s * 1000,
        maxRetries: LOGS.max_retries,
        maxRetryWait: LOGS.max_retry_wait_s * 1000,
      });
      state.sent += result.sent;
    } catch (error) {
      opened = this.#failed(error, send.length, hash, counts, standing, state);
    }
    if (!opened && probeUntil !== null) clearBreaker(hash, probeUntil);
  }

  /** SDK 05's failure table: the reason a batch was not sent, the stop or hold it opens (returns true), the reasons that stand. */
  #failed(
    error: unknown,
    total: number,
    hash: string,
    counts: Record<string, number>,
    standing: Set<string>,
    state: { untilMs: number | null; sent: number },
  ): boolean {
    const accepted = error instanceof APIError ? (error.partialResult?.sent ?? 0) : 0;
    state.sent += accepted;
    const unsent = Math.max(0, total - accepted);
    const now = this.#clock.now();
    if (error instanceof InvalidPayloadError) {
      add(counts, 'invalid_payload', total);
      return false;
    }
    if (error instanceof ConfigurationError) {
      add(counts, 'config', total);
      standing.add('config');
      return false;
    }
    if (error instanceof LogVolumeLimitError) {
      add(counts, 'volume_limit', unsent);
      const until = error.retryAfter !== null ? now + error.retryAfter * 1000 : (error.resumesAt ?? now + HOUR_MS);
      state.untilMs = this.#open(hash, Math.min(until, now + HOUR_MS), 'volume_limit');
      return true;
    }
    if (error instanceof RateLimitError) {
      add(counts, 'rate_limited', unsent);
      state.untilMs = this.#open(hash, now + (error.retryAfter !== null ? error.retryAfter * 1000 : HOLD_MS), 'held');
      return true;
    }
    if (error instanceof APIConnectionError) {
      add(counts, 'connection', unsent);
      state.untilMs = this.#open(hash, now + HOLD_MS, 'held');
      return true;
    }
    if (error instanceof APIError) {
      const status = error.status;
      const reason = status === null ? 'internal' : `rejected_${status}`;
      add(counts, reason, unsent);
      if (status !== null && (status === 403 || status >= 500)) {
        state.untilMs = this.#open(hash, now + HOLD_MS, 'held');
        return true;
      }
      if (status !== null && (error instanceof UnexpectedResponseError || status < 400 || status === 404)) standing.add(reason);
      return false;
    }
    add(counts, 'internal', total);
    return false;
  }

  #open(hash: string, untilMs: number, reason: 'held' | 'volume_limit'): number {
    openBreaker(hash, untilMs, reason);
    return Math.min(untilMs, this.#clock.now() + HOUR_MS);
  }

  /** At most one report per flush; a standing reason at most hourly (D19). Returns the report lines written. */
  #report(counts: Record<string, number>, standing: Set<string>, untilMs: number | null, key: string): string[] {
    const reasons = Object.keys(counts);
    if (reasons.length === 0) return [];
    const now = this.#clock.now();
    const due: Record<string, number> = {};
    for (const reason of reasons) {
      const lines = counts[reason] ?? 0;
      if (!standing.has(reason)) {
        due[reason] = lines;
        continue;
      }
      const last = lastReported(key, reason);
      if (last === null || now - last >= HOUR_MS) {
        due[reason] = lines;
        markReported(key, reason, now);
      }
    }
    if (Object.keys(due).length === 0) return [];
    const self = this.#options.selfLogger;
    const logger = ((): ClientLogger | null => {
      try {
        return typeof self === 'function' ? self() : (self ?? null);
      } catch {
        return null;
      }
    })();
    if (logger === null) return [];
    const message = `WatchTower15 logs: lines not sent: ${Object.entries(due)
      .map(([reason, lines]) => `${reason} ${lines}`)
      .join(', ')}`;
    const fields: Record<string, unknown> = { wt15_report: true, wt15_lines: due };
    if (untilMs !== null) fields.wt15_until = new Date(untilMs).toISOString();
    this.#reporting = true;
    try {
      logger.warn(message, fields);
    } catch {
      // a self logger that throws changes nothing
    } finally {
      this.#reporting = false;
    }
    return [message];
  }
}

function add(counts: Record<string, number>, reason: string, lines: number): void {
  if (lines > 0) counts[reason] = (counts[reason] ?? 0) + lines;
}

function sum(counts: Record<string, number>): number {
  return Object.values(counts).reduce((total, n) => total + n, 0);
}
