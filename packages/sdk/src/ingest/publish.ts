import type { RequestOptions } from '../api/types.js';
import { ConfigurationError, APIError, InvalidPayloadError } from '../core/errors.js';
import { getFixedSecret, getMetricsToken, hasSecret } from '../core/secrets.js';
import type { SecretKind } from '../core/secrets.js';
import type { Clock } from '../core/clock.js';
import { HOUSE } from '../generated/house.js';
import { INGEST } from '../generated/ingest.js';
import type { Sender } from '../http/sender.js';
import { IngestResult, MetricSourceListing } from './result.js';
import { byteLength, cutUtf8, gzip, randomHex, sha256Hex, wellFormed } from './utf8.js';

/** What `push()` takes after the items (D16): the per-call options and an `idempotencyKey` of 1 to 100 visible ASCII characters. */
export interface IngestPushOptions extends RequestOptions {
  idempotencyKey?: string;
}

/** What the publishers need of a client. */
export interface IngestDeps {
  readonly sender: Sender;
  readonly handle: object;
  readonly ingestUrl: string;
  readonly clock: Clock;
}

const CALLER_KEY = /^[!-~]{1,100}$/;
const METRICS_PATH = '/api/metric-sources/ingest';
const LOGS_PATH = '/api/log-sources/ingest';
const DAY_MS = 86_400_000;

type Plain = Record<string, unknown>;

function isPlain(value: unknown): value is Plain {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date);
}

/** Epoch milliseconds of a `recorded_at`, or `null` when it names no time (PHP's `seconds()`, in ms). */
function millisOf(value: unknown): number | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.getTime();
  if (typeof value === 'string' && /^\d{10,}$/.test(value)) value = Number(value);
  if (typeof value === 'number' && Number.isFinite(value)) return value >= 100_000_000_000 ? value : value * 1000;
  if (typeof value === 'string' && value.trim() !== '') {
    const at = Date.parse(value);
    return Number.isNaN(at) ? null : at;
  }
  return null;
}

function allWellFormed(item: Plain): string | null {
  for (const [name, value] of Object.entries(item)) {
    if (typeof value === 'string' && !value.isWellFormed()) return name;
  }
  return null;
}

function encode(item: Plain, label: string, index: number): string {
  try {
    return JSON.stringify(item);
  } catch (error) {
    throw new InvalidPayloadError(
      `${label} ${index} cannot be encoded as JSON: ${error instanceof Error ? error.message : 'unknown error'}.`,
    );
  }
}

function perCall(options: IngestPushOptions | undefined): RequestOptions | undefined {
  if (options === undefined) return undefined;
  const { idempotencyKey: _key, ...rest } = options;
  void _key;
  return rest;
}

abstract class Publisher {
  protected readonly deps: IngestDeps;

  constructor(deps: IngestDeps) {
    this.deps = deps;
  }

  /** The SHA-256 of the credential (never the credential), resolving a metrics token function when there is one. */
  protected async tokenHash(kind: 'logs' | 'metrics'): Promise<string> {
    const slot: SecretKind = kind;
    if (!hasSecret(this.deps.handle, slot)) {
      throw new ConfigurationError(
        `No ${kind === 'metrics' ? 'metrics token' : 'logs token'} is configured: ingest.${kind}.push() needs one.`,
        kind === 'metrics' ? 'metricsToken' : 'logsToken',
      );
    }
    const token =
      kind === 'metrics' ? await getMetricsToken(this.deps.handle, this.deps.clock.now()) : getFixedSecret(this.deps.handle, 'logs');
    if (token === null) {
      throw new ConfigurationError(`No ${kind === 'metrics' ? 'metrics token' : 'logs token'} is configured.`);
    }
    return sha256Hex(token);
  }

  /** Cuts the items into chunks within the caps, keys and gzips each, sends them in order, and adds the answers up (D16). */
  protected async pushChunks(
    kind: 'logs' | 'metrics',
    envelopeKey: 'lines' | 'points',
    operation: string,
    path: string,
    items: string[],
    backfill: boolean[],
    callerKey: string | undefined,
    options: IngestPushOptions | undefined,
  ): Promise<IngestResult> {
    if (items.length === 0) return IngestResult.empty(kind);
    if (callerKey !== undefined && !CALLER_KEY.test(callerKey)) {
      throw new InvalidPayloadError('The idempotency key must be 1 to 100 visible ASCII characters, with no space.');
    }
    const caps = kind === 'metrics' ? HOUSE.caps.metrics : HOUSE.caps.logs;
    const open = `{"${envelopeKey}":[`;
    const overhead = byteLength(open) + 2;
    const sizes = items.map((item) => byteLength(item));
    sizes.forEach((size, index) => {
      if (size + overhead > caps.max_bytes) {
        throw new InvalidPayloadError(`Item ${index} is ${size} bytes encoded, over the ${caps.max_bytes}-byte cap of one request.`);
      }
    });

    const chunks: { json: string; count: number; backfill: boolean }[] = [];
    let current: string[] = [];
    let size = overhead;
    let old = false;
    items.forEach((item, index) => {
      let add = (sizes[index] ?? 0) + (current.length === 0 ? 0 : 1);
      if (current.length > 0 && (current.length >= caps.max_items || size + add > caps.max_bytes)) {
        chunks.push({ json: `${open}${current.join(',')}]}`, count: current.length, backfill: old });
        current = [];
        size = overhead;
        old = false;
        add = sizes[index] ?? 0;
      }
      current.push(item);
      size += add;
      old = old || (backfill[index] ?? false);
    });
    chunks.push({ json: `${open}${current.join(',')}]}`, count: current.length, backfill: old });

    const tokenHash = await this.tokenHash(kind);
    const nonce = randomHex(16);
    const total = chunks.length;
    const rejected: Record<string, number> = { ...IngestResult.empty(kind).rejected };
    const batchIds: string[] = [];
    const keys: string[] = [];
    const raw: unknown[] = [];
    let accepted = false;
    let count = 0;
    let sent = 0;
    let done = 0;
    let last: IngestResult['response'] = null;
    const result = (): IngestResult =>
      new IngestResult({
        kind,
        accepted,
        count,
        sent,
        rejected: { ...rejected },
        batchIds: [...batchIds],
        idempotencyKeys: [...keys],
        chunks: done,
        raw: [...raw],
        response: last,
      });

    for (const [index, chunk] of chunks.entries()) {
      let key: string;
      if (callerKey !== undefined) {
        key = total === 1 ? callerKey : `${callerKey}/${index}`;
      } else {
        let material = `${tokenHash}\n${index}\n${await sha256Hex(chunk.json)}`;
        if (!chunk.backfill) material += `\n${nonce}`;
        key = `wt15node-${await sha256Hex(material)}`;
      }
      const body = await gzip(chunk.json);
      let outcome;
      try {
        outcome = await this.deps.sender.execute({
          api: 'ingest',
          credential: kind === 'metrics' ? 'metrics' : 'logs',
          operation,
          method: 'POST',
          url: `${this.deps.ingestUrl}${path}`,
          policy: 'idempotent_write',
          body,
          headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
          ...(perCall(options) === undefined ? {} : { options: perCall(options) }),
        });
      } catch (error) {
        if (error instanceof APIError && done > 0) error.partialResult = result();
        throw error;
      }
      const data = outcome.data;
      done += 1;
      last = outcome.response;
      sent += chunk.count;
      accepted = accepted || data.accepted === true;
      const n = data[kind === 'metrics' ? 'points' : 'lines'];
      count += typeof n === 'number' && Number.isInteger(n) ? n : 0;
      if (typeof data.batch_id === 'string') batchIds.push(data.batch_id);
      keys.push(key);
      raw.push(data);
      if (kind === 'metrics' && isPlain(data.rejected)) {
        for (const [reason, value] of Object.entries(data.rejected)) {
          if (typeof value === 'number' && Number.isInteger(value)) rejected[reason] = (rejected[reason] ?? 0) + value;
        }
      }
    }
    return result();
  }
}

/** `client.ingest.metrics` (D16). */
export class MetricsPublisher extends Publisher {
  /**
   * Sends points to the metric source: cut into chunks of at most 1,000 points and 1,000,000 bytes, each gzipped and keyed. A point with a `recorded_at` older
   * than 30 days is keyed by its content, so a retry is the same batch; any other chunk is keyed by a per-call nonce. A failing chunk throws with the chunks
   * before it as `partialResult`.
   *
   * @throws InvalidPayloadError before anything is sent, for a point or a key that breaks the rules
   */
  async push(points: readonly object[], options?: IngestPushOptions): Promise<IngestResult> {
    if (points.length === 0) return IngestResult.empty('metrics');
    const cutoff = this.deps.clock.now() - HOUSE.caps.backfill_age_days * DAY_MS;
    const encoded: string[] = [];
    const backfill: boolean[] = [];
    const types: readonly string[] = INGEST.metric_types;
    points.forEach((raw: unknown, index) => {
      if (!isPlain(raw)) throw new InvalidPayloadError(`Point ${index} must be an object.`);
      const point: Plain = { ...raw };
      const hasUuid = typeof point.metric_uuid === 'string' && point.metric_uuid !== '';
      const type = point.metric_type;
      if ((type === undefined || type === null) && !hasUuid) {
        throw new InvalidPayloadError(`Point ${index} needs \`metric_type\` (${types.map((t) => `\`${t}\``).join(' or ')}).`);
      }
      if (type !== undefined && type !== null && !(typeof type === 'string' && types.includes(type))) {
        throw new InvalidPayloadError(`Point ${index} has a \`metric_type\` that is not ${types.map((t) => `\`${t}\``).join(' or ')}.`);
      }
      if ('value' in point && !(typeof point.value === 'number' && Number.isFinite(point.value))) {
        throw new InvalidPayloadError(`Point ${index} has a \`value\` that is not a finite number.`);
      }
      const bad = allWellFormed(point);
      if (bad !== null) throw new InvalidPayloadError(`Point ${index} has a \`${bad}\` that is not well-formed text (a lone surrogate).`);
      const at = millisOf(point.recorded_at);
      backfill.push(at !== null && at < cutoff);
      if (point.recorded_at instanceof Date) point.recorded_at = point.recorded_at.getTime();
      encoded.push(encode(point, 'Point', index));
    });
    return this.pushChunks('metrics', 'points', 'ingest.metrics.push', METRICS_PATH, encoded, backfill, options?.idempotencyKey, options);
  }

  /** The metric source's metrics and its limit (`GET /api/metric-sources/ingest`). */
  async list(options?: RequestOptions): Promise<MetricSourceListing> {
    const result = await this.deps.sender.execute({
      api: 'ingest',
      credential: 'metrics',
      operation: 'ingest.metrics.list',
      method: 'GET',
      url: `${this.deps.ingestUrl}${METRICS_PATH}`,
      policy: 'read',
      ...(options === undefined ? {} : { options }),
    });
    return new MetricSourceListing(result.data, result.response);
  }
}

/** `client.ingest.logs` (D16). */
export class LogsPublisher extends Publisher {
  /**
   * Sends log lines to the log source: chunks of at most 1,000 lines and 5,000,000 bytes, each gzipped and keyed as {@link MetricsPublisher.push}'s. A string
   * that is not well-formed is made so (U+FFFD); `message` and `raw_line` are cut at 65,536 UTF-8 bytes on a character boundary; a `Date` `logged_at` becomes
   * RFC 3339 UTC with milliseconds.
   *
   * @throws InvalidPayloadError before anything is sent, for a line or a key that breaks the rules
   */
  async push(lines: readonly object[], options?: IngestPushOptions): Promise<IngestResult> {
    if (lines.length === 0) return IngestResult.empty('logs');
    const encoded: string[] = [];
    lines.forEach((raw: unknown, index) => {
      if (!isPlain(raw)) throw new InvalidPayloadError(`Line ${index} must be an object.`);
      const line: Plain = {};
      for (const [name, value] of Object.entries(raw)) line[name] = typeof value === 'string' ? wellFormed(value) : value;
      const message = line.message;
      if (typeof message !== 'string' || message.trim() === '') {
        throw new InvalidPayloadError(`Line ${index} needs a \`message\` that is not blank.`);
      }
      const max = HOUSE.caps.message_bytes;
      line.message = cutUtf8(message, max);
      if (typeof line.raw_line === 'string') line.raw_line = cutUtf8(line.raw_line, max);
      if (line.logged_at instanceof Date) {
        if (Number.isNaN(line.logged_at.getTime()))
          throw new InvalidPayloadError(`Line ${index} has a \`logged_at\` that is not a valid date.`);
        line.logged_at = line.logged_at.toISOString();
      }
      encoded.push(encode(line, 'Line', index));
    });
    return this.pushChunks('logs', 'lines', 'ingest.logs.push', LOGS_PATH, encoded, [], options?.idempotencyKey, options);
  }
}

/** `client.ingest`: the two publishers. */
export class IngestServices {
  readonly metrics: MetricsPublisher;
  readonly logs: LogsPublisher;

  constructor(deps: IngestDeps) {
    this.metrics = new MetricsPublisher(deps);
    this.logs = new LogsPublisher(deps);
  }
}
