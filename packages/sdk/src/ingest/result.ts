import type { ResponseInfo } from '../http/response-info.js';
import { INGEST } from '../generated/ingest.js';

/** What a push of metrics or logs returned (D16): its chunks' answers added up. */
export class IngestResult {
  /** `metrics` or `logs`. */
  readonly kind: 'logs' | 'metrics';
  /** True when at least one chunk was accepted. */
  readonly accepted: boolean;
  /** The points or lines the server counted, added over the chunks. */
  readonly count: number;
  /** The points or lines sent. */
  readonly sent: number;
  /** For metrics: how many points the server rejected for each reason (every reason at 0 when absent); empty for logs. */
  readonly rejected: Readonly<Record<string, number>>;
  readonly batchIds: readonly string[];
  /** The `Idempotency-Key` of each chunk. */
  readonly idempotencyKeys: readonly string[];
  /** How many chunks were sent. */
  readonly chunks: number;
  /** The decoded answer of each chunk. */
  readonly raw: readonly unknown[];
  /** The `ResponseInfo` of the last chunk's answer; `null` when nothing was sent. */
  readonly response: ResponseInfo | null;

  constructor(init: {
    kind: 'logs' | 'metrics';
    accepted: boolean;
    count: number;
    sent: number;
    rejected: Record<string, number>;
    batchIds: string[];
    idempotencyKeys: string[];
    chunks: number;
    raw: unknown[];
    response: ResponseInfo | null;
  }) {
    this.kind = init.kind;
    this.accepted = init.accepted;
    this.count = init.count;
    this.sent = init.sent;
    this.rejected = init.rejected;
    this.batchIds = init.batchIds;
    this.idempotencyKeys = init.idempotencyKeys;
    this.chunks = init.chunks;
    this.raw = init.raw;
    this.response = init.response;
  }

  /** The result of a push that sent nothing. */
  static empty(kind: 'logs' | 'metrics'): IngestResult {
    const rejected: Record<string, number> = {};
    if (kind === 'metrics') {
      for (const reason of INGEST.rejection_reasons) rejected[reason] = 0;
    }
    return new IngestResult({
      kind,
      accepted: false,
      count: 0,
      sent: 0,
      rejected,
      batchIds: [],
      idempotencyKeys: [],
      chunks: 0,
      raw: [],
      response: null,
    });
  }

  /** The rejected points, over every reason. */
  rejectedTotal(): number {
    return Object.values(this.rejected).reduce((sum, n) => sum + n, 0);
  }
}

/** One metric of the metric source's listing. */
export interface SourceMetric {
  readonly uuid: string;
  readonly key: string;
  readonly type: string;
  readonly status: string;
}

/** What `ingest.metrics.list()` returned: the source's metrics and its limit. */
export class MetricSourceListing {
  readonly metrics: readonly SourceMetric[];
  readonly maxMetrics: number | null;
  readonly used: number | null;
  /** The decoded answer. */
  readonly raw: Readonly<Record<string, unknown>>;
  readonly response: ResponseInfo;

  constructor(data: Record<string, unknown>, response: ResponseInfo) {
    const text = (from: Record<string, unknown>, key: string): string => {
      const value = from[key];
      return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? String(value) : '';
    };
    this.metrics = (Array.isArray(data.metrics) ? (data.metrics as unknown[]) : [])
      .filter((m): m is Record<string, unknown> => typeof m === 'object' && m !== null && !Array.isArray(m))
      .map((m) => ({ uuid: text(m, 'uuid'), key: text(m, 'key'), type: text(m, 'type'), status: text(m, 'status') }));
    const limits = typeof data.limits === 'object' && data.limits !== null ? (data.limits as Record<string, unknown>) : {};
    this.maxMetrics = Number.isInteger(limits.max_metrics) ? (limits.max_metrics as number) : null;
    this.used = Number.isInteger(limits.used) ? (limits.used as number) : null;
    this.raw = data;
    this.response = response;
  }
}
