import type { RequestOptions, WriteRequestOptions } from '../api/types.js';
import { HOUSE } from '../generated/house.js';
import { CLOCK_KEY } from './clock.js';
import type { Clock } from './clock.js';
import { CredentialFormat } from './credentials.js';
import type { CredentialKind } from './credentials.js';
import { ConfigurationError } from './errors.js';
import { variableFor } from './requirement.js';
import type { ClientLogger } from './logger.js';
import type { MetricsTokenProvider } from './secrets.js';
import { trimWhitespace } from './text.js';

/** What `new WatchTower15({...})` takes (D6). */
export interface ClientOptions {
  /** An API key, `wt15ak_…`: for the `/v1` API. */
  apiKey?: string;
  /** A metric source token, `wt15ms_…`, or a function returning one (or a promise of one), called only when a request is about to be sent with it. */
  metricsToken?: MetricsTokenProvider | string;
  /** A log source token, `wt15ls_…`. */
  logsToken?: string;
  /** The `/v1` base URL: `https://rest.watchtower15.com/v1` when absent. */
  apiUrl?: string;
  /** The ingest base URL: `https://api.watchtower15.com` when absent. */
  ingestUrl?: string;
  /** The whole request's time limit in milliseconds: more than 0, at most 300000; 15000 when absent. */
  timeout?: number;
  /** How many times a failed request may be sent again: 0 to 10; 2 when absent. */
  maxRetries?: number;
  /** A `fetch` to send through instead of the global one. */
  fetch?: typeof fetch;
  /** Where the SDK logs; nothing is logged when absent. */
  logger?: ClientLogger;
  /** `name/version` of the application, added to the `User-Agent`. */
  appInfo?: string;
  /** A client refuses to be built where `window.document` exists, because a key in a page is a key published; `true` lifts it. */
  dangerouslyAllowBrowser?: boolean;
}

/** The names an options object may carry (string keys only: the clock seam's symbol key is not one). */
export const OPTION_NAMES: readonly string[] = [
  'apiKey',
  'metricsToken',
  'logsToken',
  'apiUrl',
  'ingestUrl',
  'timeout',
  'maxRetries',
  'fetch',
  'logger',
  'appInfo',
  'dangerouslyAllowBrowser',
];

export const DEFAULT_API_URL: string = HOUSE.client.api_url;
export const DEFAULT_INGEST_URL: string = HOUSE.client.ingest_url;
export const DEFAULT_TIMEOUT_MS: number = HOUSE.client.timeout_s * 1000;
export const DEFAULT_MAX_RETRIES: number = HOUSE.client.max_retries;
export const MAX_TIMEOUT_MS: number = HOUSE.client.bounds.timeout_s.max * 1000;
export const MAX_RETRIES: number = HOUSE.client.bounds.max_retries.max;

const APP_INFO = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._+-]+$/;

/** The environment variable of each option `fromEnvironment()` reads (D6). */
export const ENVIRONMENT: Readonly<Record<'apiKey' | 'apiUrl' | 'ingestUrl' | 'logsToken' | 'metricsToken', string>> = {
  apiKey: 'WT15_API_KEY',
  metricsToken: 'WT15_METRICS_TOKEN',
  logsToken: 'WT15_LOGS_TOKEN',
  apiUrl: 'WT15_API_URL',
  ingestUrl: 'WT15_INGEST_URL',
};

/** `timeout`, `maxRetries` and `maxRetryWait` of a client or a call, each held to D6's bounds, else `ConfigurationError` naming the option (RET-10). */
export function checkTimeout(value: unknown, option = 'timeout'): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || !(value > 0 && value <= MAX_TIMEOUT_MS)) {
    throw new ConfigurationError(`\`${option}\` must be above 0 and at most ${MAX_TIMEOUT_MS} milliseconds.`, option);
  }
  return value;
}

export function checkMaxRetries(value: unknown, option = 'maxRetries'): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_RETRIES) {
    throw new ConfigurationError(`\`${option}\` must be a whole number between 0 and ${MAX_RETRIES}.`, option);
  }
  return value;
}

export function checkMaxRetryWait(value: unknown, option = 'maxRetryWait'): number {
  if (typeof value !== 'number' || Number.isNaN(value) || value < 0) {
    throw new ConfigurationError(`\`${option}\` must be 0 or more milliseconds.`, option);
  }
  return value;
}

export function checkAppInfo(value: unknown): string {
  if (typeof value !== 'string' || !APP_INFO.test(value)) {
    throw new ConfigurationError('`appInfo` must look like `name/version`, with letters, digits and `._+-` only.', 'appInfo');
  }
  return value;
}

/** The per-call options of a request, each checked; `idempotencyKey` is accepted here, and refused on a read by the runner (RET-12). */
export function checkRequestOptions(options: RequestOptions | WriteRequestOptions | undefined): void {
  if (options === undefined) return;
  if (options.timeout !== undefined) checkTimeout(options.timeout);
  if (options.maxRetries !== undefined) checkMaxRetries(options.maxRetries);
  if (options.maxRetryWait !== undefined) checkMaxRetryWait(options.maxRetryWait);
}

/**
 * A credential given as a string: trimmed of PHP's whitespace set (space, tab, LF, CR, NUL, vertical tab), an empty one absent, one of another kind or of no
 * known shape refused naming the right option (CRED-06).
 */
export function credential(value: string | undefined, option: string, kind: CredentialKind): string | null {
  if (value === undefined) return null;
  if (typeof value !== 'string') {
    throw new ConfigurationError(`\`${option}\` must be a string.`, option);
  }
  const text = trimWhitespace(value);
  if (text === '') return null;
  const valid =
    kind === 'api_key'
      ? CredentialFormat.isApiKey(text)
      : kind === 'metrics_token'
        ? CredentialFormat.isMetricsToken(text)
        : CredentialFormat.isLogsToken(text);
  if (valid) return text;
  const actual = CredentialFormat.kindOf(text);
  if (actual !== null && actual !== kind) {
    throw new ConfigurationError(
      `This is ${CredentialFormat.describe(text)}: pass it as \`${CredentialFormat.optionFor(actual)}\` (${variableFor(CredentialFormat.optionFor(actual)) ?? 'its environment variable'}), not \`${option}\`.`,
      option,
    );
  }
  const shape =
    kind === 'api_key'
      ? 'an API key: `wt15ak_`, 64 lower-case hex characters and a 6-character checksum'
      : kind === 'metrics_token'
        ? 'a metric source token: `wt15ms_` and 64 lower-case hex characters'
        : 'a log source token: `wt15ls_` and 64 lower-case hex characters';
  throw new ConfigurationError(
    `\`${option}\` (\`${CredentialFormat.mask(text)}\`) is not the shape of ${shape}; check it was pasted whole.`,
    option,
  );
}

/** The clock seam of an options object, or `undefined` (D33). */
export function clockOf(options: object): Clock | undefined {
  return (options as Record<symbol, Clock | undefined>)[CLOCK_KEY];
}

/** Refuses an unknown string-keyed option, naming it; symbol keys (the clock seam) are not options. */
export function refuseUnknownOptions(options: object, where: string): void {
  for (const name of Object.keys(options)) {
    if (!OPTION_NAMES.includes(name)) {
      throw new ConfigurationError(`${where} has no option \`${name}\`; the options are ${OPTION_NAMES.join(', ')}.`, name);
    }
  }
}
