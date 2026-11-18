import { ConsoleLogger } from '@nestjs/common';
import type { LoggerService, LogLevel } from '@nestjs/common';
import { Logger } from '@watchtower15/sdk';
import type { LoggerOptions } from '@watchtower15/sdk';

/** Nest's levels as the API's: log info, fatal critical, verbose and debug debug, warn warning, error error. */
const LEVELS: Readonly<Record<string, string>> = {
  log: 'info',
  fatal: 'critical',
  verbose: 'debug',
  debug: 'debug',
  warn: 'warning',
  error: 'error',
};

function textOf(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof Error) return value.stack ?? `${value.name}: ${value.message}`;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/**
 * A Nest `LoggerService` that forwards to an inner logger (`ConsoleLogger` by default) and ships each line through a WatchTower15 `Logger` (D22): `log` is
 * `info`, `fatal` `critical`, `verbose` `debug`. A failure of either never reaches the application.
 */
export class WatchTower15Logger implements LoggerService {
  readonly #inner: LoggerService;
  readonly #shipper: Logger;

  constructor(options: LoggerOptions, inner?: LoggerService) {
    this.#inner = inner ?? new ConsoleLogger();
    this.#shipper = new Logger(options);
  }

  log(message: unknown, ...optionalParams: unknown[]): void {
    this.#forward('log', message, optionalParams);
  }

  error(message: unknown, ...optionalParams: unknown[]): void {
    this.#forward('error', message, optionalParams);
  }

  warn(message: unknown, ...optionalParams: unknown[]): void {
    this.#forward('warn', message, optionalParams);
  }

  debug(message: unknown, ...optionalParams: unknown[]): void {
    this.#forward('debug', message, optionalParams);
  }

  verbose(message: unknown, ...optionalParams: unknown[]): void {
    this.#forward('verbose', message, optionalParams);
  }

  fatal(message: unknown, ...optionalParams: unknown[]): void {
    this.#forward('fatal', message, optionalParams);
  }

  setLogLevels(levels: LogLevel[]): void {
    this.#inner.setLogLevels?.(levels);
  }

  /** Ships what is queued. Never rejects. */
  flush(): ReturnType<Logger['flush']> {
    return this.#shipper.flush();
  }

  /** Stops the timer and ships what is queued within `timeoutMs`. */
  close(options: { timeoutMs?: number } = {}): ReturnType<Logger['close']> {
    return this.#shipper.close(options);
  }

  #forward(level: keyof typeof LEVELS, message: unknown, params: unknown[]): void {
    try {
      (this.#inner as unknown as Record<string, ((m: unknown, ...p: unknown[]) => void) | undefined>)[level]?.(message, ...params);
    } catch {
      // the inner logger failing changes nothing
    }
    try {
      // Nest's `error(message, stack?, context?)` and `log(message, context?)`: strings after the message are a stack and a context, kept in the line.
      const rest = params.map(textOf).filter((part) => part !== '');
      const line = [textOf(message), ...rest].join('\n');
      this.#shipper.log(LEVELS[level] ?? 'info', line);
    } catch {
      // shipping failing changes nothing
    }
  }
}
