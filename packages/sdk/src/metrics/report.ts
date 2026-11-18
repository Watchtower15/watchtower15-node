/** Why a flush ended early, when it did (SDK 03's status table, D13). */
export type StopReason = 'auth' | 'config' | 'internal' | 'max_requests' | 'redirect' | 'store' | 'transport';

/** What a flush did: the outcome of one run of `flush()`, `flushIfDue()` or `close()` (D17, as PHP's `FlushReport`). */
export class FlushReport {
  /** `flushed`, `locked` (a run was already in flight) or `disabled`. */
  readonly status: 'disabled' | 'flushed' | 'locked';
  readonly bucketsSent: number;
  readonly bucketsEmpty: number;
  readonly bucketsDropped: number;
  readonly chunksDropped: number;
  readonly requests: number;
  readonly points: number;
  /** Points the server rejected, by reason. */
  readonly rejected: Readonly<Record<string, number>>;
  readonly stopReason: StopReason | null;
  /** What went wrong since the last report, counted by reason (never thrown). */
  readonly errors: Readonly<Record<string, number>>;
  /** What was wrong with the allow-list and the heartbeat key at construction. */
  readonly configProblems: readonly string[];
  readonly heartbeatAdded: boolean;

  constructor(
    status: 'disabled' | 'flushed' | 'locked',
    fields: Partial<{
      bucketsSent: number;
      bucketsEmpty: number;
      bucketsDropped: number;
      chunksDropped: number;
      requests: number;
      points: number;
      rejected: Record<string, number>;
      stopReason: StopReason | null;
      errors: Record<string, number>;
      configProblems: readonly string[];
      heartbeatAdded: boolean;
    }> = {},
  ) {
    this.status = status;
    this.bucketsSent = fields.bucketsSent ?? 0;
    this.bucketsEmpty = fields.bucketsEmpty ?? 0;
    this.bucketsDropped = fields.bucketsDropped ?? 0;
    this.chunksDropped = fields.chunksDropped ?? 0;
    this.requests = fields.requests ?? 0;
    this.points = fields.points ?? 0;
    this.rejected = fields.rejected ?? {};
    this.stopReason = fields.stopReason ?? null;
    this.errors = fields.errors ?? {};
    this.configProblems = fields.configProblems ?? [];
    this.heartbeatAdded = fields.heartbeatAdded ?? false;
  }

  /** The report as PHP's `toArray()` has it, snake_case. */
  toJSON(): Record<string, unknown> {
    return {
      status: this.status,
      buckets_sent: this.bucketsSent,
      buckets_empty: this.bucketsEmpty,
      buckets_dropped: this.bucketsDropped,
      chunks_dropped: this.chunksDropped,
      requests: this.requests,
      points: this.points,
      rejected: this.rejected,
      stop_reason: this.stopReason,
      errors: this.errors,
      config_problems: this.configProblems,
      heartbeat_added: this.heartbeatAdded,
    };
  }
}
