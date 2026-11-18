import { afterEach, describe, expect, it, vi } from 'vitest';
import { WatchTower15, stateOf } from '../src/client.js';
import { ConfigurationError } from '../src/core/errors.js';
import { noteDeprecation, resetDeprecationNotices } from '../src/core/deprecation.js';
import { VERSION } from '../src/core/version.js';
import { buildUserAgent, runtimeToken, sanitizeVersion, userAgentFor } from '../src/core/user-agent.js';
import { apiKey } from './helpers.js';
import { fixture, json, scripted } from './support.js';

afterEach(() => {
  vi.unstubAllGlobals();
  resetDeprecationNotices();
});

describe('C9 the User-Agent', () => {
  it('builds name/version, runtime, framework and appInfo', () => {
    expect(buildUserAgent('1.2.3', 'node/22.12', 'nestjs/12.0.0', 'billing/2.4.1')).toBe(
      'watchtower15-node/1.2.3 node/22.12 nestjs/12.0.0 billing/2.4.1',
    );
    expect(buildUserAgent('1.2.3', 'node/22.12', null, null)).toBe('watchtower15-node/1.2.3 node/22.12');
  });

  it('makes a branch version a safe token: v dropped, other characters to -, cut to 46, dev when empty', () => {
    expect(sanitizeVersion('v1.2.3')).toBe('1.2.3');
    expect(sanitizeVersion('dev/feature/WT15-SDK-00013 x')).toBe('dev-feature-WT15-SDK-00013-x');
    expect(sanitizeVersion('a'.repeat(80))).toHaveLength(46);
    expect(sanitizeVersion('')).toBe('dev');
    expect(sanitizeVersion('v')).toBe('dev');
    const ua = buildUserAgent('dev/feature/WT15-SDK-00013', 'node/22.12', 'nestjs/12.0.0', 'billing/2.4.1');
    expect(ua).toBe('watchtower15-node/dev-feature-WT15-SDK-00013 node/22.12 nestjs/12.0.0 billing/2.4.1');
    expect(ua.split(' ')[0]?.length).toBeLessThanOrEqual(64);
  });

  it('names the runtime: node major.minor, bun and deno when those globals exist, unknown with no process', () => {
    expect(runtimeToken()).toMatch(/^node\/\d+\.\d+$/);
    vi.stubGlobal('Bun', { version: '1.2.9' });
    expect(runtimeToken()).toBe('bun/1.2');
    vi.unstubAllGlobals();
    vi.stubGlobal('Deno', { version: { deno: '2.1.4' } });
    expect(runtimeToken()).toBe('deno/2.1');
    vi.unstubAllGlobals();
    vi.stubGlobal('process', undefined);
    expect(runtimeToken()).toBe('unknown/0');
  });

  it('is sent by the client with its framework and appInfo, and a framework is named once', async () => {
    const client = new WatchTower15({ appInfo: 'billing/2.4.1' });
    client.useFramework('nestjs', '12.0.0');
    expect(userAgentFor(stateOf(client).framework, stateOf(client).appInfo)).toBe(
      `watchtower15-node/${VERSION} ${runtimeToken()} nestjs/12.0.0 billing/2.4.1`,
    );
    expect(() => client.useFramework('express', '5.0.0')).toThrow(ConfigurationError);
    const fresh = new WatchTower15({});
    expect(() => fresh.useFramework('Nest JS', '1')).toThrow(ConfigurationError);
    expect(() => fresh.useFramework('nestjs', '1 2')).toThrow(ConfigurationError);
    const f = fixture([json(200, { data: {} })]);
    await f.send({ operation: 'op.ua' });
    expect(f.calls[0]?.headers['User-Agent']).toBe('watchtower15-node/test');
    expect(f.calls[0]?.headers.Accept).toBe('application/json');
  });
});

describe('C10 Deprecation notices', () => {
  const logger = (): { warns: { message: string; fields?: Record<string, unknown> }[]; log: Parameters<typeof noteDeprecation>[2] } => {
    const warns: { message: string; fields?: Record<string, unknown> }[] = [];
    return {
      warns,
      log: {
        debug: (): void => undefined,
        info: (): void => undefined,
        warn: (message: string, fields?: Record<string, unknown>): void =>
          void warns.push({ message, ...(fields === undefined ? {} : { fields }) }),
        error: (): void => undefined,
      },
    };
  };

  it('logs a Deprecation or Sunset header once per operation, at warn', () => {
    const { warns, log } = logger();
    const headers = new Headers({
      Deprecation: 'true',
      Sunset: 'Wed, 11 Nov 2026 23:59:59 GMT',
      Link: '<https://x/d>; rel="deprecation", <https://x/o>; rel="other"',
    });
    noteDeprecation('public.servers.view', headers, log);
    noteDeprecation('public.servers.view', headers, log);
    noteDeprecation('public.servers.list', new Headers({ Sunset: 'Wed, 11 Nov 2026 23:59:59 GMT' }), log);
    noteDeprecation('public.servers.old', new Headers({ 'Content-Type': 'application/json' }), log);
    expect(warns).toHaveLength(2);
    expect(warns[0]?.message).toContain('public.servers.view');
    expect(warns[0]?.fields?.link).toEqual(['<https://x/d>; rel="deprecation"']);
    expect(warns[1]?.fields?.deprecation).toBe('');
  });

  it('is wired into the client: one warn on its logger for two answers with the header', async () => {
    const { warns, log } = logger();
    const script = scripted([json(200, { data: 1 }, { Deprecation: 'true' }), json(200, { data: 2 }, { Deprecation: 'true' })]);
    const client = new WatchTower15({ apiKey: apiKey('7'), fetch: script.fetch, logger: log });
    const { sender } = stateOf(client);
    await sender.execute({
      api: 'v1',
      credential: 'api',
      operation: 'public.dep.view',
      method: 'GET',
      url: 'https://rest.watchtower15.com/v1/dep',
      policy: 'read',
    });
    await sender.execute({
      api: 'v1',
      credential: 'api',
      operation: 'public.dep.view',
      method: 'GET',
      url: 'https://rest.watchtower15.com/v1/dep',
      policy: 'read',
    });
    expect(warns).toHaveLength(1);
    expect(script.calls).toHaveLength(2);
    expect(script.calls[0]?.headers['User-Agent']).toBe(userAgentFor(null, null));
  });
});
