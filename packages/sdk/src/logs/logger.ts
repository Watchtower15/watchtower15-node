import type { WatchTower15 } from '../client.js';
import { stateOf } from '../client.js';
import { systemClock } from '../core/clock.js';
import type { Clock } from '../core/clock.js';
import { InvalidPayloadError } from '../core/errors.js';
import type { ClientLogger } from '../core/logger.js';
import { clockOf } from '../core/options.js';
import { LogShipper } from './ship.js';
import type { ShipResult } from './ship.js';

/** The eight levels the log API takes, from the most to the least severe. */
export const LOG_LEVELS: readonly string[] = ['emergency', 'alert', 'critical', 'error', 'warning', 'notice', 'info', 'debug'];

/** What `new Logger({...})` takes (D19). */
export interface LoggerOptions {
  /** The client whose logs token the lines go with. */
  client: WatchTower15 | (() => WatchTower15);
  /** The stream name of every line; the `name` when absent. Kept only when it matches `^[A-Za-z0-9._/@:+-]{1,255}$`. */
  stream?: string;
  /** The logger's name, as pino's `name` and winston's `label`: the stream name when no `stream` is given. */
  name?: string;
  /** Lines in a batch: 100 when absent. */
  batchSize?: number;
  /** How often the timer ships what is queued, in milliseconds: 1000 when absent; `false` turns the timer off. */
  flushIntervalMs?: number | false;
  /** Where a report of lines not sent goes. */
  selfLogger?: ClientLogger | (() => ClientLogger | null) | null;
}

function normalise(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (depth > 8) return '...';
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'function' || typeof value === 'symbol') return `[${typeof value}]`;
  if (typeof value !== 'object' || value === null) return value;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  try {
    if (value instanceof Error) return value.stack ?? `${value.name}: ${value.message}`;
    const withJson = value as { toJSON?: () => unknown };
    if (typeof withJson.toJSON === 'function') return normalise(withJson.toJSON(), depth + 1, seen);
    if (Array.isArray(value)) return value.map((item) => normalise(item, depth + 1, seen));
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, normalise(item, depth + 1, seen)]));
  } finally {
    seen.delete(value);
  }
}

function text(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '0';
  if (typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  return null;
}

/**
 * A logger that ships to WatchTower15 (D19, as PHP's `Psr3Logger`): the eight levels' methods and `log(level, message, context)`. `{placeholder}` of the
 * message is filled from the context, the context goes after the message as JSON, an `err` as its stack on lines after it; the `stream_name` is `stream`, else
 * `name`. It owns one `LogShipper`.
 */
export class Logger {
  readonly #shipper: LogShipper;
  readonly #stream: string | null;
  readonly #clock: Clock;

  constructor(options: LoggerOptions) {
    this.#stream = options.stream ?? options.name ?? null;
    const client = typeof options.client === 'function' ? null : options.client;
    this.#clock = clockOf(options) ?? (client === null ? systemClock : stateOf(client).clock);
    const shipperOptions = {
      client: options.client,
      ...(options.batchSize === undefined ? {} : { batchSize: options.batchSize }),
      ...(options.flushIntervalMs === undefined ? {} : { flushIntervalMs: options.flushIntervalMs }),
      ...(options.selfLogger === undefined ? {} : { selfLogger: options.selfLogger }),
    };
    const clock = clockOf(options);
    this.#shipper = new LogShipper(clock === undefined ? shipperOptions : { ...shipperOptions, [Symbol.for('watchtower15.clock')]: clock });
  }

  emergency(message: string, context: Record<string, unknown> = {}): void {
    this.log('emergency', message, context);
  }

  alert(message: string, context: Record<string, unknown> = {}): void {
    this.log('alert', message, context);
  }

  critical(message: string, context: Record<string, unknown> = {}): void {
    this.log('critical', message, context);
  }

  error(message: string, context: Record<string, unknown> = {}): void {
    this.log('error', message, context);
  }

  warning(message: string, context: Record<string, unknown> = {}): void {
    this.log('warning', message, context);
  }

  notice(message: string, context: Record<string, unknown> = {}): void {
    this.log('notice', message, context);
  }

  info(message: string, context: Record<string, unknown> = {}): void {
    this.log('info', message, context);
  }

  debug(message: string, context: Record<string, unknown> = {}): void {
    this.log('debug', message, context);
  }

  /**
   * Queues a line. Never throws for anything but an unknown level.
   *
   * @throws InvalidPayloadError for a level that is not one of the eight
   */
  log(level: string, message: string, context: Record<string, unknown> = {}): void {
    if (!LOG_LEVELS.includes(level)) {
      throw new InvalidPayloadError(`Unknown log level '${level}'.`);
    }
    try {
      if (context.wt15_report !== undefined || context.wt15_level !== undefined) return;
      const line: Record<string, unknown> = {
        message: this.#compose(message, context),
        logged_at: new Date(this.#clock.now()),
        log_level: level,
      };
      if (this.#stream !== null) line.stream_name = this.#stream;
      this.#shipper.push(line as { message: string });
    } catch {
      // a logger never throws into the application
    }
  }

  /** Ships what is queued. Never rejects. */
  flush(): Promise<ShipResult> {
    return this.#shipper.flush();
  }

  /** Stops the timer and ships what is queued within `timeoutMs`. */
  close(options: { timeoutMs?: number } = {}): Promise<ShipResult> {
    return this.#shipper.close(options);
  }

  #compose(message: unknown, context: Record<string, unknown>): string {
    const base = text(message) ?? '';
    const replace = new Map<string, string>();
    for (const [key, value] of Object.entries(context)) {
      const shown = text(value);
      if (shown !== null) replace.set(`{${key}}`, shown);
    }
    let line = base.replace(/\{[^{}]+\}/g, (token) => replace.get(token) ?? token);
    const { err, ...rest } = context;
    if (Object.keys(rest).length > 0) {
      line += ` ${JSON.stringify(normalise(rest, 0, new WeakSet()))}`;
    }
    if (err instanceof Error) {
      line += `\n${err.stack ?? `${err.name}: ${err.message}`}`;
    } else if (err !== undefined) {
      line += `\n${String(text(err) ?? '[err]')}`;
    }
    return line.trimEnd();
  }
}
