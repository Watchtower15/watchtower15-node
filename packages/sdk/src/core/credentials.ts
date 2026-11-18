import { crc32 } from './crc32.js';

/** What kind of credential a value is, by its prefix. */
export type CredentialKind = 'api_key' | 'logs_token' | 'metrics_token';

const API_KEY_PREFIX = 'wt15ak_';
const METRICS_TOKEN_PREFIX = 'wt15ms_';
const LOGS_TOKEN_PREFIX = 'wt15ls_';
const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const HEX64 = /^[0-9a-f]{64}$/;

/** The base62 form of a body's CRC-32, left-padded with `0` to six characters. */
function checksum(body: string): string {
  let number = crc32(body);
  let encoded = '';
  while (number > 0) {
    encoded = (BASE62[number % 62] ?? '') + encoded;
    number = Math.floor(number / 62);
  }
  return encoded.padStart(6, '0');
}

function isToken(value: unknown, prefix: string): boolean {
  return typeof value === 'string' && value.length === 71 && value.startsWith(prefix) && HEX64.test(value.slice(7));
}

/**
 * The shapes of the three credentials, checked locally so a wrong or truncated one never reaches a host. The SDK holds its own copies of the prefixes: the
 * backend mints them, and a change to a minted shape ships an SDK release first.
 */
export class CredentialFormat {
  static readonly API_KEY_PREFIX: string = API_KEY_PREFIX;
  static readonly METRICS_TOKEN_PREFIX: string = METRICS_TOKEN_PREFIX;
  static readonly LOGS_TOKEN_PREFIX: string = LOGS_TOKEN_PREFIX;

  private constructor() {}

  /** An API key: `wt15ak_`, 64 lower-case hex characters and a 6-character checksum. */
  static isApiKey(value: unknown): boolean {
    if (typeof value !== 'string' || value.length !== 77 || !value.startsWith(API_KEY_PREFIX)) {
      return false;
    }
    const body = value.slice(7, 71);
    return HEX64.test(body) && checksum(body) === value.slice(71);
  }

  /** A metric source token: `wt15ms_` and 64 lower-case hex characters. */
  static isMetricsToken(value: unknown): boolean {
    return isToken(value, METRICS_TOKEN_PREFIX);
  }

  /** A log source token: `wt15ls_` and 64 lower-case hex characters. */
  static isLogsToken(value: unknown): boolean {
    return isToken(value, LOGS_TOKEN_PREFIX);
  }

  /** What a value is, by its prefix, or `null`. */
  static kindOf(value: string): CredentialKind | null {
    if (value.startsWith(API_KEY_PREFIX)) return 'api_key';
    if (value.startsWith(METRICS_TOKEN_PREFIX)) return 'metrics_token';
    if (value.startsWith(LOGS_TOKEN_PREFIX)) return 'logs_token';
    return null;
  }

  /** A masked form: the prefix, `…` and four characters (an API key's are the four before its checksum). A value with no known prefix shows nothing of itself. */
  static mask(value: string): string {
    const kind = CredentialFormat.kindOf(value);
    if (kind === null) {
      return '…';
    }
    if (kind === 'api_key') {
      return `${API_KEY_PREFIX}…${value.length >= 17 ? value.slice(-10, -6) : ''}`;
    }
    return `${value.slice(0, 7)}…${value.length >= 11 ? value.slice(-4) : ''}`;
  }

  /** A sentence naming what a value is, for a value given in the wrong slot. */
  static describe(value: string): string {
    switch (CredentialFormat.kindOf(value)) {
      case 'api_key':
        return `an API key (\`${CredentialFormat.mask(value)}\`)`;
      case 'metrics_token':
        return `a metric source token (\`${CredentialFormat.mask(value)}\`)`;
      case 'logs_token':
        return `a log source token (\`${CredentialFormat.mask(value)}\`)`;
      default:
        return 'an unrecognised value (`…`)';
    }
  }

  /** The option a kind of value belongs in. */
  static optionFor(kind: CredentialKind): string {
    return kind === 'api_key' ? 'apiKey' : kind === 'metrics_token' ? 'metricsToken' : 'logsToken';
  }
}
