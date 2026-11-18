import { LogShipper } from '@watchtower15/sdk';
import type { ClientLogger, LogLineInput, WatchTower15 } from '@watchtower15/sdk';
import Transport from 'winston-transport';
import type { TransportStreamOptions } from 'winston-transport';

/** What `new WatchTower15Transport({...})` takes (D21). */
export interface WatchTower15TransportOptions extends TransportStreamOptions {
  /** The client whose logs token the lines go with, or a function returning it when first needed. */
  client: WatchTower15 | (() => WatchTower15);
  /** The stream name of every line; the record's `label` when absent. */
  stream?: string;
  /** Lines in a batch: 100 when absent. */
  batchSize?: number;
  /** How often the timer ships what is queued, in milliseconds: 1000 when absent; `false` turns the timer off. */
  flushIntervalMs?: number | false;
  /** Where a report of lines not sent goes. */
  selfLogger?: ClientLogger | (() => ClientLogger | null) | null;
}

/** winston's npm levels and syslog's eight, as the API's levels: warn becomes warning, http info, verbose and silly debug; syslog's keep their meaning. */
const LEVELS: Readonly<Record<string, string>> = {
  error: 'error',
  warn: 'warning',
  info: 'info',
  http: 'info',
  verbose: 'debug',
  debug: 'debug',
  silly: 'debug',
  emerg: 'emergency',
  alert: 'alert',
  crit: 'critical',
  warning: 'warning',
  notice: 'notice',
};

const SKIPPED = new Set(['level', 'message', 'label', 'stack', 'splat']);

/** winston's level as the API's level; an unknown one is `info`. */
export function levelOf(level: unknown): string {
  return typeof level === 'string' ? (LEVELS[level] ?? 'info') : 'info';
}

/** One winston `info` object as a line: the message, the meta as JSON, a `stack` after it, the `label` as the stream name unless `stream` is given. */
export function toLine(info: Record<string, unknown>, stream: string | undefined): LogLineInput {
  const meta: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(info)) {
    if (!SKIPPED.has(key)) meta[key] = value;
  }
  let message = typeof info.message === 'string' ? info.message : info.message === undefined ? '' : JSON.stringify(info.message);
  if (Object.keys(meta).length > 0) message = `${message} ${JSON.stringify(meta)}`.trimStart();
  if (typeof info.stack === 'string' && info.stack !== '') message = `${message}\n${info.stack}`;
  const line: LogLineInput = { message, log_level: levelOf(info.level), logged_at: new Date() };
  const name = stream ?? (typeof info.label === 'string' ? info.label : undefined);
  if (name !== undefined) line.stream_name = name;
  if (info.wt15_report !== undefined) line.wt15_report = info.wt15_report;
  return line;
}

/**
 * A winston transport that ships to WatchTower15 (D21): `log(info, callback)` queues the line and calls back at once, and `close()` flushes what is queued.
 */
export class WatchTower15Transport extends Transport {
  readonly #shipper: LogShipper;
  readonly #stream: string | undefined;
  #closing: Promise<undefined> | null = null;

  constructor(options: WatchTower15TransportOptions) {
    super(options);
    this.#stream = options.stream;
    this.#shipper = new LogShipper({
      client: options.client,
      ...(options.batchSize === undefined ? {} : { batchSize: options.batchSize }),
      ...(options.flushIntervalMs === undefined ? {} : { flushIntervalMs: options.flushIntervalMs }),
      ...(options.selfLogger === undefined ? {} : { selfLogger: options.selfLogger }),
    });
  }

  override log(info: Record<string, unknown>, callback: () => void): void {
    this.#shipper.push(toLine(info, this.#stream));
    callback();
  }

  /** What winston calls on `logger.close()`: starts shipping what is queued and stops the timer. Await {@link WatchTower15Transport.flush} for its end. */
  override close(): void {
    this.#closing ??= this.#shipper.close().then(() => undefined);
  }

  /** Resolves when everything queued has been shipped: after `close()`, when that has finished; otherwise one flush. */
  async flush(): Promise<void> {
    await (this.#closing ?? this.#shipper.flush());
  }
}

export default WatchTower15Transport;
