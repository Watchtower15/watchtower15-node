import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { APIResource } from '../src/api/resource.js';
import { WatchTower15 } from '../src/client.js';
import { CredentialFormat } from '../src/core/credentials.js';
import { ConfigurationError } from '../src/core/errors.js';
import { forgetMetricsMemo, getFixedSecret, getMetricsToken, hasSecret, MEMO_MS } from '../src/core/secrets.js';
import { apiKey, logsToken, metricsToken } from './helpers.js';

const KEY = apiKey('e');
const METRICS = metricsToken('f');
const LOGS = logsToken('a');

function everything(client: WatchTower15): string {
  return [inspect(client, { depth: 10, showHidden: true }), JSON.stringify(client), JSON.stringify(Object.entries(client))].join('\n');
}

describe('C3 no credential anywhere', () => {
  it('shows masked forms only through inspect, JSON and a walk of the properties', () => {
    const client = new WatchTower15({ apiKey: KEY, metricsToken: METRICS, logsToken: LOGS });
    const text = everything(client);
    for (const secret of [KEY, METRICS, LOGS, KEY.slice(7, 40), METRICS.slice(7, 40), LOGS.slice(7, 40)]) {
      expect(text).not.toContain(secret);
    }
    expect(text).toContain(CredentialFormat.mask(KEY));
    // An API area is named after the API (`userApiKeys` lists the user's keys) and holds no credential: the client's other own
    // properties are held to the names.
    const own = Object.getOwnPropertyNames(client).filter(
      (name) => !((client as unknown as Record<string, unknown>)[name] instanceof APIResource),
    );
    expect(own.join(',')).not.toMatch(/key|token|secret/i);
  });

  it('carries no credential into a structuredClone, whether it throws or not', () => {
    const client = new WatchTower15({ apiKey: KEY, metricsToken: METRICS, logsToken: LOGS });
    const cloned = ((): string => {
      try {
        return JSON.stringify(structuredClone(client));
      } catch {
        return 'threw';
      }
    })();
    for (const secret of [KEY, METRICS, LOGS]) {
      expect(cloned).not.toContain(secret);
    }
  });

  it('shows a metrics token function as `function <name>, unresolved`, then the masked memo', async () => {
    const provide = (): string => METRICS;
    const client = new WatchTower15({ metricsToken: provide });
    expect(client.toJSON().metricsToken).toBe('function provide, unresolved');
    expect(inspect(client)).toContain('function provide, unresolved');
    expect(everything(client)).not.toContain(METRICS);
    expect(await getMetricsToken(client, 1000)).toBe(METRICS);
    expect(client.toJSON().metricsToken).toBe(CredentialFormat.mask(METRICS));
    expect(new WatchTower15({ metricsToken: () => METRICS }).toJSON().metricsToken).toContain('unresolved');
  });

  it('holds the store on globalThis non-enumerable and non-writable under Symbol.for', () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, Symbol.for('watchtower15.secrets'));
    expect(descriptor).toBeDefined();
    expect(descriptor?.enumerable).toBe(false);
    expect(descriptor?.writable).toBe(false);
    expect(Object.keys(globalThis)).not.toContain('watchtower15.secrets');
  });
});

describe('the metrics token as a function', () => {
  it('is called only when needed, kept 300 s on the clock, forgotten on request, and refused when it returns the wrong thing', async () => {
    let calls = 0;
    const client = new WatchTower15({
      metricsToken: () => {
        calls += 1;
        return Promise.resolve(` ${METRICS}\n`);
      },
    });
    expect(calls).toBe(0);
    expect(hasSecret(client, 'metrics')).toBe(true);
    expect(await getMetricsToken(client, 0)).toBe(METRICS);
    expect(await getMetricsToken(client, MEMO_MS)).toBe(METRICS);
    expect(calls).toBe(1);
    expect(await getMetricsToken(client, MEMO_MS + 1)).toBe(METRICS);
    expect(calls).toBe(2);
    forgetMetricsMemo(client);
    expect(await getMetricsToken(client, MEMO_MS + 2)).toBe(METRICS);
    expect(calls).toBe(3);
    const empty = new WatchTower15({ metricsToken: () => '  ' });
    await expect(getMetricsToken(empty, 0)).rejects.toThrow(ConfigurationError);
    const swapped = new WatchTower15({ metricsToken: () => KEY });
    await expect(getMetricsToken(swapped, 0)).rejects.toThrow(/an API key/);
    const boom = new Error('provider failed');
    const throwing = new WatchTower15({ metricsToken: () => Promise.reject(boom) });
    await expect(getMetricsToken(throwing, 0)).rejects.toBe(boom);
  });

  it('gives an API key and a logs token in full to the sender alone', () => {
    const client = new WatchTower15({ apiKey: KEY, logsToken: LOGS });
    expect(getFixedSecret(client, 'api')).toBe(KEY);
    expect(getFixedSecret(client, 'logs')).toBe(LOGS);
    expect(getFixedSecret(new WatchTower15({}), 'api')).toBeNull();
  });
});
