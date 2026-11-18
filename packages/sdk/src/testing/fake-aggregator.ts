import { Aggregator } from '../metrics/aggregator.js';
import type { AggregatorOptions } from '../metrics/aggregator.js';
import type { FlushReport } from '../metrics/report.js';
import { AssertionError } from './assertion.js';
import { FakeClient } from './fake-client.js';

/**
 * An `Aggregator` for tests (D23): records what is counted, and its `flush()` is always final, into its `FakeClient`, so the open minute reaches
 * `client.pushedPoints()` with no waiting.
 */
export class FakeAggregator extends Aggregator {
  readonly client: FakeClient;
  readonly #increments: { key: string; by: number }[] = [];
  readonly #gauges: { key: string; value: number }[] = [];

  constructor(options: Partial<Omit<AggregatorOptions, 'client'>> & { client?: FakeClient } = {}) {
    const client = options.client ?? new FakeClient();
    super({ flushIntervalMs: false, ...options, client });
    this.client = client;
  }

  override increment(key: string, by = 1): void {
    this.#increments.push({ key, by });
    super.increment(key, by);
  }

  override gauge(key: string, value: number): void {
    this.#gauges.push({ key, value });
    super.gauge(key, value);
  }

  /** Always final: the open bucket is sent too. */
  override flush(): Promise<FlushReport> {
    return super.flush({ final: true });
  }

  increments(): readonly { key: string; by: number }[] {
    return [...this.#increments];
  }

  gauges(): readonly { key: string; value: number }[] {
    return [...this.#gauges];
  }

  /** Fails unless `key` was incremented (by `by` in all, when given). */
  assertIncremented(key: string, by?: number): void {
    const total = this.#increments.filter((i) => i.key === key).reduce((sum, i) => sum + i.by, 0);
    if (!this.#increments.some((i) => i.key === key) || (by !== undefined && total !== by)) {
      throw new AssertionError(`Expected ${key} to be incremented${by !== undefined ? ` by ${by}` : ''}, it was incremented by ${total}.`);
    }
  }

  /** Fails unless `key` was set (to `value`, when given). */
  assertGaugeSet(key: string, value?: number): void {
    const sets = this.#gauges.filter((g) => g.key === key);
    if (sets.length === 0 || (value !== undefined && !sets.some((g) => g.value === value))) {
      throw new AssertionError(
        `Expected the gauge ${key} to be set${value !== undefined ? ` to ${value}` : ''}, it was set to: ${sets.map((g) => g.value).join(', ') || 'nothing'}.`,
      );
    }
  }

  assertNothingRecorded(): void {
    if (this.#increments.length > 0 || this.#gauges.length > 0) {
      throw new AssertionError(
        `Expected nothing to be recorded, ${this.#increments.length} increment(s) and ${this.#gauges.length} gauge(s) were.`,
      );
    }
  }
}
