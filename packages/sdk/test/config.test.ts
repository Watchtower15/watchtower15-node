import { afterEach, describe, expect, it, vi } from 'vitest';
import { WatchTower15 } from '../src/client.js';
import { CLOCK_KEY } from '../src/core/clock.js';
import { CredentialFormat } from '../src/core/credentials.js';
import { ConfigurationError } from '../src/core/errors.js';
import { checkRequestOptions } from '../src/core/options.js';
import { apiKey, logsToken, metricsToken } from './helpers.js';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function refused(build: () => unknown, option: string | null = null): ConfigurationError {
  try {
    build();
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigurationError);
    const failure = error as ConfigurationError;
    if (option !== null) {
      expect(failure.option).toBe(option);
      expect(failure.message).toContain(option);
    }
    return failure;
  }
  throw new Error('expected a ConfigurationError');
}

describe('C1 options and bounds', () => {
  it('holds each option at its bound and refuses it past it, naming the option', () => {
    expect(() => new WatchTower15({ timeout: 300_000 })).not.toThrow();
    expect(() => new WatchTower15({ maxRetries: 0 })).not.toThrow();
    expect(() => new WatchTower15({ maxRetries: 10 })).not.toThrow();
    refused(() => new WatchTower15({ timeout: 0 }), 'timeout');
    refused(() => new WatchTower15({ timeout: 300_001 }), 'timeout');
    refused(() => new WatchTower15({ timeout: Number.NaN }), 'timeout');
    refused(() => new WatchTower15({ maxRetries: -1 }), 'maxRetries');
    refused(() => new WatchTower15({ maxRetries: 11 }), 'maxRetries');
    refused(() => new WatchTower15({ maxRetries: 1.5 }), 'maxRetries');
    refused(() => new WatchTower15({ appInfo: 'no-slash' }), 'appInfo');
    expect(() => new WatchTower15({ appInfo: 'billing/2.4.1' })).not.toThrow();
  });

  it('holds the per-call options to the same bounds', () => {
    expect(() => checkRequestOptions({ timeout: 300_000, maxRetries: 10, maxRetryWait: 0 })).not.toThrow();
    expect(() => checkRequestOptions(undefined)).not.toThrow();
    expect(() => checkRequestOptions({ timeout: 0 })).toThrow(ConfigurationError);
    expect(() => checkRequestOptions({ maxRetries: -1 })).toThrow(ConfigurationError);
    expect(() => checkRequestOptions({ maxRetryWait: -1 })).toThrow(ConfigurationError);
    expect(() => checkRequestOptions({ maxRetryWait: -1 })).toThrow(/maxRetryWait/);
  });

  it('refuses an unknown option naming it, and accepts the clock seam symbol key', () => {
    refused(() => new WatchTower15({ timeOut: 5 } as never), 'timeOut');
    const clock = { now: (): number => 0, sleep: (): Promise<void> => Promise.resolve() };
    expect(() => new WatchTower15({ [CLOCK_KEY]: clock })).not.toThrow();
    refused(() => new WatchTower15({ [CLOCK_KEY]: {} }));
  });

  it('reads the environment in fromEnvironment(): blanks are absent, an override wins', () => {
    const key = apiKey('1');
    vi.stubEnv('WT15_API_KEY', `  ${key}\n`);
    vi.stubEnv('WT15_METRICS_TOKEN', '   ');
    vi.stubEnv('WT15_LOGS_TOKEN', logsToken('2'));
    vi.stubEnv('WT15_API_URL', 'http://localhost:8000/v1/');
    vi.stubEnv('WT15_INGEST_URL', '');
    const client = WatchTower15.fromEnvironment();
    const dump = client.toJSON();
    expect(dump.apiKey).toBe(CredentialFormat.mask(key));
    expect(dump.metricsToken).toBeNull();
    expect(dump.logsToken).toBe(CredentialFormat.mask(logsToken('2')));
    expect(dump.apiUrl).toBe('http://localhost:8000/v1');
    expect(dump.ingestUrl).toBe('https://api.watchtower15.com');
    const other = apiKey('3');
    expect(WatchTower15.fromEnvironment({ apiKey: other }).toJSON().apiKey).toBe(CredentialFormat.mask(other));
    expect(WatchTower15.fromEnvironment({ apiKey: '' }).toJSON().apiKey).toBeNull();
    expect(WatchTower15.fromEnvironment({ apiKey: undefined }).toJSON().apiKey).toBe(CredentialFormat.mask(key));
    refused(() => WatchTower15.fromEnvironment({ nope: 1 } as never), 'nope');
  });

  it('builds with overrides alone when globalThis.process is absent', () => {
    const key = apiKey('4');
    vi.stubGlobal('process', undefined);
    const dump = (() => {
      try {
        return WatchTower15.fromEnvironment({ apiKey: key, logsToken: logsToken('5') }).toJSON();
      } finally {
        vi.unstubAllGlobals();
      }
    })();
    expect(dump.apiKey).toBe(CredentialFormat.mask(key));
    expect(dump.metricsToken).toBeNull();
  });
});

describe('C2 credentials', () => {
  it('accepts valid ones, trimmed, and treats a blank as absent', () => {
    const key = apiKey('6');
    const client = new WatchTower15({ apiKey: ` \t${key}\n\0`, metricsToken: ` ${metricsToken('7')}\r\n`, logsToken: '  ' });
    const dump = client.toJSON();
    expect(dump.apiKey).toBe(CredentialFormat.mask(key));
    expect(dump.metricsToken).toBe(CredentialFormat.mask(metricsToken('7')));
    expect(dump.logsToken).toBeNull();
  });

  it('refuses truncated, mis-checksummed and swapped credentials naming the kind and the right option', () => {
    const key = apiKey('8');
    refused(() => new WatchTower15({ apiKey: key.slice(0, 40) }), 'apiKey');
    refused(() => new WatchTower15({ apiKey: `${key.slice(0, 76)}${key.endsWith('0') ? '1' : '0'}` }), 'apiKey');
    refused(() => new WatchTower15({ metricsToken: metricsToken().slice(0, 50) }), 'metricsToken');
    const swapped = refused(() => new WatchTower15({ apiKey: logsToken('9') }), 'apiKey');
    expect(swapped.message).toContain('a log source token');
    expect(swapped.message).toContain('`logsToken`');
    expect(refused(() => new WatchTower15({ logsToken: key }), 'logsToken').message).toContain('an API key');
    expect(refused(() => new WatchTower15({ metricsToken: key }), 'metricsToken').message).toContain('`apiKey`');
    refused(() => new WatchTower15({ apiKey: 'garbage' }), 'apiKey');
  });

  it('never prints a refused credential in full', () => {
    const key = apiKey('d');
    const failure = refused(() => new WatchTower15({ apiKey: key.slice(0, 70) }));
    expect(failure.message).not.toContain(key.slice(0, 70));
    expect(failure.message).toContain('wt15ak_…');
  });
});

describe('C4 base URLs', () => {
  it('accepts http only for loopback, refuses user-info and a query, drops a trailing slash', () => {
    expect(new WatchTower15({ apiUrl: 'http://localhost' }).toJSON().apiUrl).toBe('http://localhost');
    expect(new WatchTower15({ apiUrl: 'http://127.0.0.1:9/v1' }).toJSON().apiUrl).toBe('http://127.0.0.1:9/v1');
    expect(new WatchTower15({ ingestUrl: 'http://[::1]:9' }).toJSON().ingestUrl).toBe('http://[::1]:9');
    refused(() => new WatchTower15({ apiUrl: 'http://example.com' }), 'apiUrl');
    refused(() => new WatchTower15({ apiUrl: 'https://user:pw@example.com/v1' }), 'apiUrl');
    refused(() => new WatchTower15({ ingestUrl: 'https://example.com/?x=1' }), 'ingestUrl');
    refused(() => new WatchTower15({ ingestUrl: 'https://example.com/#frag' }), 'ingestUrl');
    refused(() => new WatchTower15({ apiUrl: 'not a url' }), 'apiUrl');
    expect(new WatchTower15({ apiUrl: 'https://example.com/v1/' }).toJSON().apiUrl).toBe('https://example.com/v1');
  });
});

describe('C5 browsers', () => {
  it('refuses a client where window.document exists unless dangerouslyAllowBrowser is true', () => {
    vi.stubGlobal('window', { document: {} });
    refused(() => new WatchTower15({}), 'dangerouslyAllowBrowser');
    expect(() => new WatchTower15({ dangerouslyAllowBrowser: true })).not.toThrow();
  });
});
