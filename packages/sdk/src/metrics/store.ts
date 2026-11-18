/** The counts and levels of one minute. */
export interface BucketData {
  readonly count: Map<string, number>;
  readonly level: Map<string, number>;
}

/**
 * The aggregator's in-memory store (D17): one per aggregator, per process, with its own instance id, so two processes' points both count. Buckets are keyed
 * by their minute (`floor(seconds / 60)`).
 */
export class MemoryStore {
  readonly instanceId: string;
  private readonly buckets = new Map<number, BucketData>();
  private lastFlushed: number | null = null;
  private readonly claims = new Map<string, number>();
  private readonly errorCounts = new Map<string, number>();
  private readonly openSends = new Map<number, number>();

  constructor(instanceId: string) {
    this.instanceId = instanceId;
  }

  increment(bucket: number, key: string, by: number): void {
    const data = this.data(bucket);
    data.count.set(key, (data.count.get(key) ?? 0) + by);
  }

  setLevel(bucket: number, key: string, value: number): void {
    this.data(bucket).level.set(key, value);
  }

  read(bucket: number): BucketData {
    return this.buckets.get(bucket) ?? { count: new Map(), level: new Map() };
  }

  forget(bucket: number): void {
    this.buckets.delete(bucket);
  }

  last(): number | null {
    return this.lastFlushed;
  }

  markFlushed(bucket: number): void {
    this.lastFlushed = bucket;
  }

  /** True once for a name until its time (seconds) has passed. */
  claimOnce(name: string, nowSeconds: number, ttlSeconds: number): boolean {
    const until = this.claims.get(name);
    if (until !== undefined && until > nowSeconds) return false;
    this.claims.set(name, nowSeconds + ttlSeconds);
    return true;
  }

  count(reason: string, by = 1): void {
    this.errorCounts.set(reason, (this.errorCounts.get(reason) ?? 0) + by);
  }

  /** The error counts since the last call, which empties them. */
  takeErrors(): Record<string, number> {
    const taken = Object.fromEntries([...this.errorCounts].filter(([, n]) => n > 0));
    this.errorCounts.clear();
    return taken;
  }

  /** How many times a bucket was sent while open, then one more (the `|o<n>` of a final flush's key). */
  nextOpenSend(bucket: number): number {
    const n = this.openSends.get(bucket) ?? 0;
    this.openSends.set(bucket, n + 1);
    return n;
  }

  /** Forgets the open-send count of buckets older than `bucket`. */
  trimOpenSends(bucket: number): void {
    for (const b of this.openSends.keys()) if (b < bucket) this.openSends.delete(b);
  }

  private data(bucket: number): BucketData {
    let found = this.buckets.get(bucket);
    if (found === undefined) {
      found = { count: new Map(), level: new Map() };
      this.buckets.set(bucket, found);
    }
    return found;
  }
}
