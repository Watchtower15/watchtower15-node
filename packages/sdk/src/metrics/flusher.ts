import {
  APIError,
  APIUserAbortError,
  AuthenticationError,
  ConfigurationError,
  InvalidPayloadError,
  RateLimitError,
  ServerError,
  ServiceUnavailableError,
  APIConnectionError,
  UnexpectedResponseError,
} from '../core/errors.js';
import type { Clock } from '../core/clock.js';
import type { ClientLogger } from '../core/logger.js';
import { getMetricsToken } from '../core/secrets.js';
import { sha256Hex } from '../ingest/utf8.js';
import type { MetricsPublisher } from '../ingest/publish.js';
import { FlushReport } from './report.js';
import type { StopReason } from './report.js';
import { MemoryStore } from './store.js';

/** The most points in one request (the caps of the generated house.ts bound it too). */
const CHUNK_POINTS = 1000;

/** What one run has done so far: read by the report, and by `close()` when its timeout passes first. */
export class FlushRun {
  bucketsSent = 0;
  bucketsEmpty = 0;
  bucketsDropped = 0;
  chunksDropped = 0;
  requests = 0;
  points = 0;
  rejected: Record<string, number> = {};
  stop: StopReason | null = null;
  heartbeatAdded = false;
  readonly controller: AbortController = new AbortController();
}

/** What the flusher needs of its aggregator. */
export interface FlusherDeps {
  readonly client: object;
  readonly publisher: MetricsPublisher;
  readonly store: MemoryStore;
  readonly clock: Clock;
  readonly allowList: Readonly<Record<string, 'count' | 'level'>> | null;
  readonly heartbeat: string | null;
  readonly configProblems: readonly string[];
  readonly enabled: boolean;
  readonly maxBuckets: number;
  readonly maxRequests: number;
  readonly timeout: number;
  readonly deadlineSeconds: number;
  readonly logger: ClientLogger;
}

type Point = { metric: string; value: number; recorded_at: number; metric_type: 'count' | 'level' };

/**
 * Sends the closed buckets, oldest first (D17, as PHP's `Flusher`): one push per closed bucket in chunks of 1,000 points, each chunk under a frozen key,
 * `maxRetries` 0, within `maxRequests` and 90 s a run; a run in flight makes the next one report `locked`; every outcome ends in SDK 03's status table
 * (stop reason and error counter); a heartbeat count goes into the current bucket each run.
 */
export class Flusher {
  private readonly deps: FlusherDeps;
  private running = false;
  /** The run in flight, for `close()`. */
  current: FlushRun | null = null;

  constructor(deps: FlusherDeps) {
    this.deps = deps;
  }

  async flush(final = false): Promise<FlushReport> {
    const { store } = this.deps;
    if (!this.deps.enabled) return new FlushReport('disabled', { configProblems: this.deps.configProblems });
    if (this.running) {
      return new FlushReport('locked', { errors: store.takeErrors(), configProblems: this.deps.configProblems });
    }
    this.running = true;
    const run = new FlushRun();
    this.current = run;
    try {
      await this.work(run, final);
    } catch {
      run.stop = 'internal';
      store.count('internal');
    } finally {
      this.running = false;
      this.current = null;
    }
    const report = this.report(run, store.takeErrors());
    this.warn(report);
    return report;
  }

  /** The report of a run as it stands, with its stop reason set: what `close()` returns when its timeout passes first. */
  snapshot(run: FlushRun, stop: StopReason): FlushReport {
    run.stop = stop;
    return this.report(run, this.deps.store.takeErrors());
  }

  /** The error counts a flush that could not run reports (the store failed). */
  storeFailureReport(): FlushReport {
    const report = new FlushReport('flushed', {
      stopReason: 'store',
      errors: this.deps.store.takeErrors(),
      configProblems: this.deps.configProblems,
    });
    this.warn(report);
    return report;
  }

  private nowSeconds(): number {
    return Math.floor(this.deps.clock.now() / 1000);
  }

  private async work(run: FlushRun, final: boolean): Promise<void> {
    const { store, maxBuckets, maxRequests, deadlineSeconds } = this.deps;
    const startedAt = this.nowSeconds();
    const current = Math.floor(startedAt / 60);
    if (this.deps.heartbeat !== null) {
      store.increment(current, this.deps.heartbeat, 1);
      run.heartbeatAdded = true;
    }
    let last = store.last();
    // A final flush sends the open bucket too (the store is the process's own); any other run only the buckets closed for more than the 5 s grace and a minute's end.
    const newest = final ? current : Math.floor((startedAt - 65) / 60);
    const lowTo = current - maxBuckets - 1;
    const lowFrom = last === null ? current - maxBuckets - 60 : Math.max(last + 1, current - maxBuckets - 60);
    if (lowFrom <= lowTo) {
      for (let b = lowFrom; b <= lowTo; b += 1) {
        const data = store.read(b);
        if (data.count.size > 0 || data.level.size > 0) {
          store.forget(b);
          store.count('dropped_age');
          run.bucketsDropped += 1;
        }
      }
      store.markFlushed(lowTo);
      last = lowTo;
    }
    const from = last === null ? current - maxBuckets : Math.max(last + 1, current - maxBuckets);
    for (let b = from; b <= newest; b += 1) {
      const points = this.points(b);
      // A final flush sends the open bucket without marking it flushed: what is counted into it afterwards (a serverless invocation's next delta) is sent again,
      // under a key that carries the times it was sent open (`|o<n>`), so it never repeats an earlier body's key.
      const open = final && b === current;
      if (points.length === 0) {
        store.forget(b);
        if (!open) store.markFlushed(b);
        run.bucketsEmpty += 1;
        continue;
      }
      if (run.requests >= maxRequests || this.nowSeconds() - startedAt >= deadlineSeconds) {
        run.stop = 'max_requests';
        return;
      }
      const openSend = open ? store.nextOpenSend(b) : null;
      let sent = false;
      for (let index = 0; index * CHUNK_POINTS < points.length; index += 1) {
        if (this.nowSeconds() - startedAt >= deadlineSeconds) {
          run.stop = 'max_requests';
          return;
        }
        const chunk = points.slice(index * CHUNK_POINTS, (index + 1) * CHUNK_POINTS);
        const outcome = await this.send(run, b, index, chunk, openSend);
        if (outcome === 'done') sent = true;
        else if (outcome !== 'dropped') {
          run.stop = outcome;
          return;
        }
      }
      store.forget(b);
      if (!open) store.markFlushed(b);
      if (sent) run.bucketsSent += 1;
    }
    store.trimOpenSends(current - 1);
  }

  private async send(
    run: FlushRun,
    bucket: number,
    index: number,
    chunk: Point[],
    openSend: number | null,
  ): Promise<'dropped' | 'done' | StopReason> {
    try {
      const json = JSON.stringify(chunk);
      const token = await getMetricsToken(this.deps.client, this.deps.clock.now());
      if (token === null) throw new ConfigurationError('No metrics token is configured.', 'metricsToken');
      const tokenHash = await sha256Hex(token);
      const material = `${tokenHash}|${await sha256Hex(this.deps.store.instanceId)}|60|${bucket}|${index}|${await sha256Hex(json)}${openSend === null ? '' : `|o${openSend}`}`;
      const key = `wt15agg-${await sha256Hex(material)}`;
      run.requests += 1;
      const result = await this.deps.publisher.push(chunk, {
        idempotencyKey: key,
        timeout: this.deps.timeout,
        maxRetries: 0,
        signal: run.controller.signal,
      });
      run.points += result.count;
      for (const [reason, n] of Object.entries(result.rejected)) {
        if (n > 0) run.rejected[reason] = (run.rejected[reason] ?? 0) + n;
      }
      return 'done';
    } catch (error) {
      return this.outcome(run, error);
    }
  }

  /** SDK 03's status table: what an error ends the run with, and what it counts. */
  private outcome(run: FlushRun, error: unknown): 'dropped' | StopReason {
    const { store } = this.deps;
    if (error instanceof APIUserAbortError) return 'max_requests';
    if (error instanceof InvalidPayloadError || error instanceof SyntaxError) return this.dropChunk(run);
    if (error instanceof AuthenticationError) {
      store.count('auth');
      return 'auth';
    }
    if (error instanceof ConfigurationError) {
      store.count('config');
      return 'config';
    }
    if (error instanceof UnexpectedResponseError) {
      if (error.status !== null && error.status >= 300 && error.status <= 399) {
        store.count('redirect');
        return 'redirect';
      }
      store.count('transport');
      return 'transport';
    }
    if (
      error instanceof APIConnectionError ||
      error instanceof RateLimitError ||
      error instanceof ServerError ||
      error instanceof ServiceUnavailableError
    ) {
      store.count('transport');
      return 'transport';
    }
    if (error instanceof APIError) {
      if (error.status === 408) {
        store.count('transport');
        return 'transport';
      }
      if (error.status !== null && error.status >= 400 && error.status <= 499) return this.dropChunk(run);
    }
    store.count('internal');
    return 'internal';
  }

  private dropChunk(run: FlushRun): 'dropped' {
    this.deps.store.count('dropped_rejected');
    run.chunksDropped += 1;
    return 'dropped';
  }

  /** The points of a bucket: counts that are not 0 and levels, by key, a key held as both a count and a level counted as a type conflict. */
  private points(bucket: number): Point[] {
    const data = this.deps.store.read(bucket);
    const at = bucket * 60 * 1000;
    const points = new Map<string, Point>();
    const allow = this.deps.allowList;
    for (const [key, sum] of data.count) {
      if (sum !== 0) points.set(key, { metric: key, value: sum, recorded_at: at, metric_type: allow?.[key] ?? 'count' });
    }
    for (const [key, value] of data.level) {
      if (data.count.has(key)) {
        this.deps.store.count('type_conflict');
        continue;
      }
      points.set(key, { metric: key, value, recorded_at: at, metric_type: allow?.[key] ?? 'level' });
    }
    return [...points.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, point]) => point);
  }

  private report(run: FlushRun, errors: Record<string, number>): FlushReport {
    return new FlushReport('flushed', {
      bucketsSent: run.bucketsSent,
      bucketsEmpty: run.bucketsEmpty,
      bucketsDropped: run.bucketsDropped,
      chunksDropped: run.chunksDropped,
      requests: run.requests,
      points: run.points,
      rejected: { ...run.rejected },
      stopReason: run.stop,
      errors,
      configProblems: this.deps.configProblems,
      heartbeatAdded: run.heartbeatAdded,
    });
  }

  private warn(report: FlushReport): void {
    if (
      Object.keys(report.errors).length === 0 &&
      report.stopReason === null &&
      Object.keys(report.rejected).length === 0 &&
      report.configProblems.length === 0
    )
      return;
    try {
      this.deps.logger.warn('WatchTower15 metrics flush needs attention.', {
        stop_reason: report.stopReason,
        errors: report.errors,
        rejected: report.rejected,
        config_problems: report.configProblems,
        requests: report.requests,
        points: report.points,
      });
    } catch {
      // a logger that throws changes nothing
    }
  }
}
