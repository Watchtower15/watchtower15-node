import { describe, expect, it } from 'vitest';
import { runCli } from '../src/cli/run.js';
import { VERSION } from '../src/core/version.js';
import { apiKey, logsToken, metricsToken } from './helpers.js';
import { json, networkError, problem, scripted } from './support.js';
import type { Step } from './support.js';

async function run(
  argv: string[],
  env: Record<string, string | undefined>,
  steps: Step[] = [],
): Promise<{ code: number; out: string; err: string; calls: number }> {
  const script = scripted(steps.length > 0 ? steps : [json(200, { data: {} })]);
  let out = '';
  let err = '';
  const code = await runCli(
    argv,
    env,
    { out: (t) => (out += t), err: (t) => (err += t) },
    { fetch: script.fetch, now: () => Date.parse('2026-11-18T10:00:00Z') },
  );
  return { code, out, err, calls: script.calls.length };
}

describe('T3 the CLI', () => {
  it('exits 2 naming the variables when nothing is set', async () => {
    const r = await run(['test'], {});
    expect(r.code).toBe(2);
    expect(r.err).toContain('WT15_API_KEY');
    expect(r.err).toContain('WT15_METRICS_TOKEN');
    expect(r.err).toContain('WT15_LOGS_TOKEN');
    expect(r.calls).toBe(0);
  });

  it('exits 2 with a malformed key, naming its variable and showing it masked only', async () => {
    const bad = `${apiKey('1').slice(0, 70)}`;
    const r = await run(['test'], { WT15_API_KEY: bad });
    expect(r.code).toBe(2);
    expect(r.err).toContain('WT15_API_KEY');
    expect(r.err).toContain('wt15ak_…');
    expect(r.err).not.toContain(bad);
    expect(r.calls).toBe(0);
    const swapped = await run(['test'], { WT15_API_KEY: logsToken('2') });
    expect(swapped.code).toBe(2);
    expect(swapped.err).toContain('a log source token');
  });

  it('checks the API key with me(), the metrics token with the listing, the logs token by format, and prints the clock skew', async () => {
    const r = await run(['test'], { WT15_API_KEY: apiKey('1'), WT15_METRICS_TOKEN: metricsToken('2'), WT15_LOGS_TOKEN: logsToken('3') }, [
      json(200, { data: { organisation: { name: 'Acme' } } }, { Date: 'Wed, 18 Nov 2026 10:00:05 GMT' }),
      json(200, {
        status: 'success',
        metrics: [{ uuid: 'u', key: 'orders', type: 'count', status: 'approved' }],
        limits: { max_metrics: 50, used: 1 },
      }),
    ]);
    expect(r.code).toBe(0);
    expect(r.out).toContain('api key: ok - organisation Acme');
    expect(r.out).toContain('metrics token: ok - 1 metric(s), 1 of 50 used');
    expect(r.out).toContain('logs token: ok - format checked only');
    expect(r.out).toContain('clock skew: +5 s');
    expect(r.calls).toBe(2);
    expect(r.out).not.toContain(apiKey('1'));
  });

  it('exits 1 when a check fails, with the error named', async () => {
    const r = await run(['test'], { WT15_API_KEY: apiKey('1') }, [problem(401, 'unauthenticated')]);
    expect(r.code).toBe(1);
    expect(r.out).toContain('api key: FAILED');
    expect(r.out).toContain('AuthenticationError (HTTP 401)');
    expect(r.out).toContain('metrics token: not configured');
  });

  it('says reached, an edge or proxy answered, or not reached, for --reachability, with no credential', async () => {
    const reached = await run(['test', '--reachability'], {}, [
      problem(401, 'unauthenticated'),
      json(401, { status: 'failure', message: 'no', data: {} }),
    ]);
    expect(reached.code).toBe(0);
    expect(reached.out).toContain('REST API (https://rest.watchtower15.com/v1): reached WatchTower15');
    expect(reached.out).toContain('Ingest API (https://api.watchtower15.com): reached WatchTower15');
    const edge = await run(['test', '--reachability'], {}, [
      new Response('<html>blocked</html>', { status: 403, headers: { 'Content-Type': 'text/html' } }),
      networkError('ENOTFOUND'),
    ]);
    expect(edge.code).toBe(1);
    expect(edge.out).toContain('an edge or proxy answered, not WatchTower15');
    expect(edge.out).toContain('not reached (ENOTFOUND)');
  });

  it('prints JSON with --json, for a check and for reachability', async () => {
    const r = await run(['test', '--json'], { WT15_LOGS_TOKEN: logsToken('3') });
    const parsed = JSON.parse(r.out) as { checks: Record<string, { configured: boolean; ok: boolean | null }>; ok: boolean };
    expect(parsed.ok).toBe(true);
    expect(parsed.checks.logs_token).toMatchObject({ configured: true, ok: true });
    expect(parsed.checks.api_key).toMatchObject({ configured: false, ok: null });
    const reach = await run(['test', '--reachability', '--json'], {}, [problem(401, 'x'), problem(401, 'x')]);
    expect((JSON.parse(reach.out) as { reachability: { api: { verdict: string } } }).reachability.api.verdict).toBe('reached');
    const none = await run(['test', '--json'], {});
    expect(none.code).toBe(2);
    expect((JSON.parse(none.out) as { error: string }).error).toContain('Nothing is configured');
  });

  it('prints the User-Agent and the spec version for --version, and the usage with exit 2 for anything else', async () => {
    const v = await run(['--version'], {});
    expect(v.code).toBe(0);
    expect(v.out).toMatch(
      new RegExp(`^watchtower15-node/${VERSION.replace(/\./g, '\\.')} node/\\d+\\.\\d+ \\(spec 1\\.0\\.0\\+sha\\.[0-9a-f]{12}\\)\\n$`),
    );
    expect((await run([], {})).code).toBe(2);
    expect((await run(['flush'], {})).code).toBe(2);
  });
});
