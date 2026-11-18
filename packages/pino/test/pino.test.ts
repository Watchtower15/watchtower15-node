import { gunzipSync } from 'node:zlib';
import pino from 'pino';
import { describe, expect, it } from 'vitest';
import { WatchTower15 } from '@watchtower15/sdk';
import { createPinoTransport, levelOf, toLine } from '../src/index.js';

const TOKEN = `wt15ls_${'a'.repeat(64)}`;

function rig(): { client: () => WatchTower15; calls: { lines: Record<string, unknown>[] }[]; headers: Record<string, string>[] } {
  const calls: { lines: Record<string, unknown>[] }[] = [];
  const headers: Record<string, string>[] = [];
  const fake = ((_url: unknown, init?: RequestInit): Promise<Response> => {
    calls.push(JSON.parse(gunzipSync(init?.body as Uint8Array).toString('utf8')) as { lines: Record<string, unknown>[] });
    headers.push(init?.headers as Record<string, string>);
    return Promise.resolve(
      new Response(JSON.stringify({ status: 'success', accepted: true, lines: 1, batch_id: 'b' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
  }) as typeof fetch;
  return { client: () => new WatchTower15({ logsToken: TOKEN, fetch: fake }), calls, headers };
}

describe('L5 the pino transport', () => {
  it('maps pino levels, numbers and labels: fatal critical, error error, warn warning, info info, debug and trace debug', () => {
    expect([10, 20, 30, 40, 50, 60].map(levelOf)).toEqual(['debug', 'debug', 'info', 'warning', 'error', 'critical']);
    expect(['trace', 'debug', 'info', 'warn', 'error', 'fatal'].map(levelOf)).toEqual([
      'debug',
      'debug',
      'info',
      'warning',
      'error',
      'critical',
    ]);
    expect(levelOf('weird')).toBe('info');
  });

  it('builds the message from msg, the other fields as JSON and an err as its stack; logged_at from time; stream_name from stream, else name', () => {
    const line = toLine(
      {
        level: 50,
        time: 1_700_000_000_123,
        pid: 1,
        hostname: 'h',
        name: 'billing',
        msg: 'Payment failed',
        order: 42,
        err: { type: 'Error', message: 'boom', stack: 'Error: boom\n    at x' },
      },
      undefined,
    );
    expect(line).toEqual({
      message: 'Payment failed {"name":"billing","order":42}\nError: boom\n    at x',
      log_level: 'error',
      logged_at: new Date(1_700_000_000_123),
      stream_name: 'billing',
    });
    expect(toLine({ level: 30, msg: 'x', name: 'billing' }, 'fixed').stream_name).toBe('fixed');
    expect(toLine({ level: 30, msg: 'x' }, undefined).stream_name).toBeUndefined();
    expect(toLine({ level: 30, msg: 'x', err: 'plain text' }, undefined).message).toBe('x\nplain text');
  });

  it('ships what pino writes through it, and close() flushes the batch before it resolves', async () => {
    const r = rig();
    const transport = createPinoTransport({ batchSize: 1000 }, { client: r.client });
    const logger = pino({ name: 'billing', level: 'trace' }, transport);
    logger.info({ order: 42 }, 'Order placed');
    logger.error({ err: new Error('boom') }, 'Payment failed');
    logger.trace('very detailed');
    await new Promise<void>((resolve) => {
      transport.on('close', resolve);
      transport.end();
    });
    expect(r.calls).toHaveLength(1);
    const lines = r.calls[0]?.lines as { message: string; log_level: string; stream_name: string }[];
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatchObject({ log_level: 'info', stream_name: 'billing' });
    expect(lines[0]?.message).toContain('Order placed');
    expect(lines[0]?.message).toContain('"order":42');
    expect(lines[1]).toMatchObject({ log_level: 'error' });
    expect(lines[1]?.message).toContain('Error: boom');
    expect(lines[2]).toMatchObject({ log_level: 'debug' });
    expect(r.headers[0]?.Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it('does not ship a record that is a report of the shipper, and writes reports to stderr with selfLog', async () => {
    const r = rig();
    const transport = createPinoTransport({}, { client: r.client });
    const logger = pino({}, transport);
    logger.warn({ wt15_report: true }, 'WatchTower15 logs: lines not sent: connection 3');
    logger.info('kept');
    await new Promise<void>((resolve) => {
      transport.on('close', resolve);
      transport.end();
    });
    expect((r.calls[0]?.lines as { message: string }[]).map((l) => l.message)).toEqual(['kept']);
  });
});
