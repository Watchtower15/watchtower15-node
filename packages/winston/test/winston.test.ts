import { gunzipSync } from 'node:zlib';
import winston from 'winston';
import { describe, expect, it } from 'vitest';
import { WatchTower15 } from '@watchtower15/sdk';
import { WatchTower15Transport, levelOf, toLine } from '../src/index.js';

const TOKEN = `wt15ls_${'b'.repeat(64)}`;

function rig(): { client: WatchTower15; lines: () => { message: string; log_level: string; stream_name?: string }[]; calls: number } {
  const bodies: { lines: { message: string; log_level: string; stream_name?: string }[] }[] = [];
  const fake = ((_url: unknown, init?: RequestInit): Promise<Response> => {
    bodies.push(JSON.parse(gunzipSync(init?.body as Uint8Array).toString('utf8')) as (typeof bodies)[number]);
    return Promise.resolve(
      new Response(JSON.stringify({ status: 'success', accepted: true, lines: 1, batch_id: 'b' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
  }) as typeof fetch;
  return {
    client: new WatchTower15({ logsToken: TOKEN, fetch: fake }),
    lines: () => bodies.flatMap((b) => b.lines),
    get calls() {
      return bodies.length;
    },
  };
}

describe('L5 the winston transport', () => {
  it('maps npm and syslog levels: warn warning, http info, verbose, debug and silly debug; syslog unchanged in meaning', () => {
    expect(['error', 'warn', 'info', 'http', 'verbose', 'debug', 'silly'].map(levelOf)).toEqual([
      'error',
      'warning',
      'info',
      'info',
      'debug',
      'debug',
      'debug',
    ]);
    expect(['emerg', 'alert', 'crit', 'error', 'warning', 'notice', 'info', 'debug'].map(levelOf)).toEqual([
      'emergency',
      'alert',
      'critical',
      'error',
      'warning',
      'notice',
      'info',
      'debug',
    ]);
    expect(levelOf('nonsense')).toBe('info');
  });

  it('builds the message from message, the meta as JSON and a stack; the label as the stream name unless stream is given', () => {
    expect(toLine({ level: 'info', message: 'Paid', label: 'billing', order: 4 }, undefined)).toMatchObject({
      message: 'Paid {"order":4}',
      log_level: 'info',
      stream_name: 'billing',
    });
    expect(toLine({ level: 'error', message: 'boom', stack: 'Error: boom\n at x' }, 'fixed')).toMatchObject({
      message: 'boom\nError: boom\n at x',
      stream_name: 'fixed',
    });
    expect(toLine({ level: 'info', message: 'x' }, undefined).stream_name).toBeUndefined();
  });

  it('ships npm levels with the label, and close() flushes the batch before it resolves', async () => {
    const r = rig();
    const transport = new WatchTower15Transport({ client: r.client, batchSize: 1000, level: 'silly' });
    const logger = winston.createLogger({
      level: 'silly',
      format: winston.format.combine(winston.format.label({ label: 'billing' }), winston.format.json()),
      transports: [transport],
    });
    for (const level of ['error', 'warn', 'info', 'http', 'verbose', 'debug', 'silly']) logger.log(level, `a ${level}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(r.calls).toBe(0);
    transport.close();
    await transport.flush();
    expect(r.calls).toBe(1);
    expect(r.lines().map((l) => l.log_level)).toEqual(['error', 'warning', 'info', 'info', 'debug', 'debug', 'debug']);
    expect(r.lines().every((l) => l.stream_name === 'billing')).toBe(true);
  });

  it('ships syslog levels unchanged in meaning', async () => {
    const r = rig();
    const transport = new WatchTower15Transport({ client: r.client, stream: 'sys', level: 'debug' });
    const logger = winston.createLogger({ levels: winston.config.syslog.levels, level: 'debug', transports: [transport] });
    for (const level of ['emerg', 'alert', 'crit', 'error', 'warning', 'notice', 'info', 'debug']) logger.log(level, `a ${level}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
    transport.close();
    await transport.flush();
    expect(r.lines().map((l) => l.log_level)).toEqual(['emergency', 'alert', 'critical', 'error', 'warning', 'notice', 'info', 'debug']);
    expect(r.lines().every((l) => l.stream_name === 'sys')).toBe(true);
  });

  it('calls back at once, without waiting for the network', () => {
    const r = rig();
    const transport = new WatchTower15Transport({ client: r.client });
    let called = false;
    transport.log({ level: 'info', message: 'x' }, () => {
      called = true;
    });
    expect(called).toBe(true);
    expect(r.calls).toBe(0);
    transport.close();
    return transport.flush();
  });
});
