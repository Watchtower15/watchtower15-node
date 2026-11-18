import build from 'pino-abstract-transport';
import { LogShipper, WatchTower15 } from '@watchtower15/sdk';
import type { ClientLogger, LogLineInput } from '@watchtower15/sdk';

/** What `pino.transport({ target: '@watchtower15/pino', options })` takes (D20): everything crosses into a worker thread, so every option is plain data. */
export interface WatchTower15PinoOptions {
  /** A log source token, `wt15ls_…`; `WT15_LOGS_TOKEN` when absent. */
  logsToken?: string;
  /** The ingest base URL; `WT15_INGEST_URL` or the default when absent. */
  ingestUrl?: string;
  /** The stream name of every record; the record's `name` when absent. */
  stream?: string;
  /** Lines in a batch: 100 when absent. */
  batchSize?: number;
  /** Writes a report of lines not sent to standard error (a worker cannot take a logger object). */
  selfLog?: boolean;
}

/** What the transport needs besides its options: a test gives its own client. */
export interface PinoTransportDeps {
  client?: () => WatchTower15;
  selfLogger?: ClientLogger;
}

const LEVELS: Readonly<Record<string, string>> = {
  fatal: 'critical',
  error: 'error',
  warn: 'warning',
  info: 'info',
  debug: 'debug',
  trace: 'debug',
};
const NUMBERS: Readonly<Record<number, string>> = { 10: 'trace', 20: 'debug', 30: 'info', 40: 'warn', 50: 'error', 60: 'fatal' };
const SKIPPED = new Set(['level', 'time', 'msg', 'pid', 'hostname']);

/** pino's level (a number, or a label) as the API's level: fatal critical, error error, warn warning, info info, debug and trace debug. */
export function levelOf(level: unknown): string {
  const label =
    typeof level === 'number'
      ? (NUMBERS[Math.round(level / 10) * 10] ??
        (level >= 60 ? 'fatal' : level >= 50 ? 'error' : level >= 40 ? 'warn' : level >= 30 ? 'info' : level >= 20 ? 'debug' : 'trace'))
      : String(level);
  return LEVELS[label] ?? 'info';
}

function timeOf(time: unknown): Date | undefined {
  if (typeof time === 'number' && Number.isFinite(time)) return new Date(time);
  if (typeof time === 'string') {
    const at = new Date(time);
    return Number.isNaN(at.getTime()) ? undefined : at;
  }
  return undefined;
}

function stackOf(err: unknown): string | null {
  if (typeof err === 'string') return err;
  if (typeof err === 'object' && err !== null) {
    const { stack, message, type, name } = err as { stack?: unknown; message?: unknown; type?: unknown; name?: unknown };
    if (typeof stack === 'string' && stack !== '') return stack;
    const head = [typeof type === 'string' ? type : typeof name === 'string' ? name : 'Error', typeof message === 'string' ? message : '']
      .filter((part) => part !== '')
      .join(': ');
    return head;
  }
  return null;
}

/** One pino record as a line: `msg`, then the other fields but level, time, msg, pid and hostname as JSON, an `err` as its stack. */
export function toLine(record: Record<string, unknown>, stream: string | undefined): LogLineInput {
  const { err, ...rest } = record;
  const fields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rest)) {
    if (!SKIPPED.has(key)) fields[key] = value;
  }
  let message = typeof record.msg === 'string' ? record.msg : '';
  if (Object.keys(fields).length > 0) message = `${message} ${JSON.stringify(fields)}`.trimStart();
  const stack = err === undefined ? null : stackOf(err);
  if (stack !== null) message = `${message}\n${stack}`;
  const line: LogLineInput = { message, log_level: levelOf(record.level) };
  const at = timeOf(record.time);
  if (at !== undefined) line.logged_at = at;
  const name = stream ?? (typeof record.name === 'string' ? record.name : undefined);
  if (name !== undefined) line.stream_name = name;
  if (record.wt15_report !== undefined) line.wt15_report = record.wt15_report;
  return line;
}

/**
 * The pino transport (D20), built on `pino-abstract-transport`, running in pino's worker thread: it builds its own client from its options (or
 * `WT15_LOGS_TOKEN`), ships each record through a `LogShipper`, and awaits the shipper's flush when it closes.
 */
export function createPinoTransport(options: WatchTower15PinoOptions = {}, deps: PinoTransportDeps = {}): ReturnType<typeof build> {
  const overrides: { logsToken?: string; ingestUrl?: string } = {};
  if (options.logsToken !== undefined) overrides.logsToken = options.logsToken;
  if (options.ingestUrl !== undefined) overrides.ingestUrl = options.ingestUrl;
  const selfLogger: ClientLogger | null =
    deps.selfLogger ??
    (options.selfLog === true
      ? {
          debug: (): void => undefined,
          info: (): void => undefined,
          error: (): void => undefined,
          warn: (message: string): void => void process.stderr.write(`${message}\n`),
        }
      : null);
  const shipper = new LogShipper({
    client: deps.client ?? ((): WatchTower15 => WatchTower15.fromEnvironment(overrides)),
    ...(options.batchSize === undefined ? {} : { batchSize: options.batchSize }),
    selfLogger,
  });
  return build(
    async (source) => {
      for await (const record of source) {
        if (typeof record === 'object' && record !== null) shipper.push(toLine(record as Record<string, unknown>, options.stream));
      }
    },
    {
      async close(): Promise<void> {
        await shipper.close();
      },
    },
  );
}

export default createPinoTransport;
