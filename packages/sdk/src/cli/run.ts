import { WatchTower15 } from '../client.js';
import { CredentialFormat } from '../core/credentials.js';
import { APIError, ConfigurationError } from '../core/errors.js';
import type { ClientOptions } from '../core/options.js';
import { userAgentFor } from '../core/user-agent.js';
import { SPEC_VERSION } from '../generated/operations.js';
import { codeFrom, decodeObject } from '../http/error-mapper.js';

/** Where the CLI writes, and what it may be given in a test. */
export interface CliIo {
  out(text: string): void;
  err(text: string): void;
}

export interface CliDeps {
  fetch?: typeof fetch;
  now?: () => number;
}

const VARIABLES: Readonly<Record<string, string>> = {
  apiKey: 'WT15_API_KEY',
  metricsToken: 'WT15_METRICS_TOKEN',
  logsToken: 'WT15_LOGS_TOKEN',
  apiUrl: 'WT15_API_URL',
  ingestUrl: 'WT15_INGEST_URL',
};

const USAGE = `Usage: watchtower15 test [--reachability] [--json]
       watchtower15 --version

  test                  checks the credentials in WT15_API_KEY, WT15_METRICS_TOKEN and WT15_LOGS_TOKEN against WatchTower15
  test --reachability   needs no credential: says whether WatchTower15 can be reached from here
  --json                prints the result as JSON
  --version             prints the User-Agent and the spec version

Exit 0: all checked well; 1: a check failed; 2: nothing is configured, or a variable is malformed.`;

/** The options of the environment the CLI is given: the first non-blank of each variable, trimmed. It reads no `.env` file. */
function optionsFrom(env: Readonly<Record<string, string | undefined>>): ClientOptions {
  const options: Record<string, string> = {};
  for (const [option, variable] of Object.entries(VARIABLES)) {
    const value = env[variable];
    if (typeof value === 'string' && value.trim() !== '') options[option] = value;
  }
  return options;
}

function failureText(error: unknown): string {
  if (error instanceof APIError)
    return `${error.constructor.name}${error.status !== null ? ` (HTTP ${error.status})` : ''}: ${error.message}`;
  return error instanceof Error ? `${error.constructor.name}: ${error.message}` : 'failed';
}

/** One unauthenticated GET, judged by what answered: WatchTower15 (its problem or its envelope), an edge or proxy, or nothing. */
async function probe(fetchFn: typeof fetch, url: string): Promise<{ verdict: 'edge' | 'not_reached' | 'reached'; detail: string }> {
  try {
    const response = await fetchFn(url, {
      method: 'GET',
      headers: { 'User-Agent': userAgentFor(null, null), Accept: 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(5000),
    });
    const body = decodeObject(await response.text());
    const ours =
      body !== null &&
      ((typeof body.code === 'string' && Number.isInteger(body.status)) || body.status === 'failure' || codeFrom(body) !== null);
    return ours ? { verdict: 'reached', detail: `HTTP ${response.status}` } : { verdict: 'edge', detail: `HTTP ${response.status}` };
  } catch (error) {
    const code = (error as { cause?: { code?: unknown } }).cause?.code;
    return { verdict: 'not_reached', detail: typeof code === 'string' ? code : 'no answer' };
  }
}

const WORDS = { reached: 'reached WatchTower15', edge: 'an edge or proxy answered, not WatchTower15', not_reached: 'not reached' } as const;

/**
 * `watchtower15 test` and friends (D24). Returns the exit code: 0, 1 (a check failed) or 2 (nothing configured, a malformed variable, a bad argument).
 * It reads only the environment it is given, never a `.env` file.
 */
export async function runCli(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  io: CliIo,
  deps: CliDeps = {},
): Promise<number> {
  const fetchFn = deps.fetch ?? globalThis.fetch;
  const now = deps.now ?? ((): number => Date.now());
  const args = argv.filter((a) => a !== '--json' && a !== '--reachability');
  const json = argv.includes('--json');
  const reachability = argv.includes('--reachability');

  if (args[0] === '--version' || args[0] === '-v') {
    io.out(`${userAgentFor(null, null)} (spec ${SPEC_VERSION})\n`);
    return 0;
  }
  if (args[0] !== 'test' || args.length > 1) {
    io.err(`${USAGE}\n`);
    return 2;
  }

  const options = optionsFrom(env);
  const urls = {
    api: (options.apiUrl ?? 'https://rest.watchtower15.com/v1').replace(/\/+$/, ''),
    ingest: (options.ingestUrl ?? 'https://api.watchtower15.com').replace(/\/+$/, ''),
  };

  if (reachability) {
    const checks = {
      api: await probe(fetchFn, `${urls.api}/me`),
      ingest: await probe(fetchFn, `${urls.ingest}/api/metric-sources/ingest`),
    };
    if (json) {
      io.out(`${JSON.stringify({ reachability: checks }, null, 2)}\n`);
    } else {
      io.out(`REST API (${urls.api}): ${WORDS[checks.api.verdict]} (${checks.api.detail})\n`);
      io.out(`Ingest API (${urls.ingest}): ${WORDS[checks.ingest.verdict]} (${checks.ingest.detail})\n`);
    }
    return checks.api.verdict === 'reached' && checks.ingest.verdict === 'reached' ? 0 : 1;
  }

  if (options.apiKey === undefined && options.metricsToken === undefined && options.logsToken === undefined) {
    const message =
      'Nothing is configured: set WT15_API_KEY, WT15_METRICS_TOKEN or WT15_LOGS_TOKEN (the CLI reads the environment only, never a .env file).';
    if (json) io.out(`${JSON.stringify({ error: message }, null, 2)}\n`);
    else io.err(`${message}\n`);
    return 2;
  }

  let client: WatchTower15;
  try {
    client = new WatchTower15({ ...options, ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }) });
  } catch (error) {
    const option = error instanceof ConfigurationError ? error.option : null;
    const variable = option !== null ? VARIABLES[option] : undefined;
    const message = `${variable !== undefined ? `${variable}: ` : ''}${error instanceof Error ? error.message : 'malformed'}`;
    if (json) io.out(`${JSON.stringify({ error: message }, null, 2)}\n`);
    else io.err(`${message}\n`);
    return 2;
  }

  const results: Record<string, { configured: boolean; ok: boolean | null; detail: string }> = {};
  let skew: number | null = null;
  if (options.apiKey !== undefined) {
    try {
      const { data, response } = await client.me().withResponse();
      const organisation = (data as { organisation?: { name?: unknown } }).organisation?.name;
      results.api_key = {
        configured: true,
        ok: true,
        detail: `organisation ${typeof organisation === 'string' ? organisation : 'unknown'}`,
      };
      const date = response.headers.get('Date');
      if (date !== null && !Number.isNaN(Date.parse(date))) skew = Math.round((Date.parse(date) - now()) / 1000);
    } catch (error) {
      results.api_key = { configured: true, ok: false, detail: failureText(error) };
    }
  } else {
    results.api_key = { configured: false, ok: null, detail: 'WT15_API_KEY is not set' };
  }
  if (options.metricsToken !== undefined) {
    try {
      const listing = await client.ingest.metrics.list();
      results.metrics_token = {
        configured: true,
        ok: true,
        detail: `${listing.metrics.length} metric(s), ${listing.used ?? '?'} of ${listing.maxMetrics ?? '?'} used`,
      };
      const date = listing.response.headers.get('Date');
      if (skew === null && date !== null && !Number.isNaN(Date.parse(date))) skew = Math.round((Date.parse(date) - now()) / 1000);
    } catch (error) {
      results.metrics_token = { configured: true, ok: false, detail: failureText(error) };
    }
  } else {
    results.metrics_token = { configured: false, ok: null, detail: 'WT15_METRICS_TOKEN is not set' };
  }
  results.logs_token =
    options.logsToken !== undefined
      ? { configured: true, ok: true, detail: `format checked only (${CredentialFormat.mask(options.logsToken.trim())})` }
      : { configured: false, ok: null, detail: 'WT15_LOGS_TOKEN is not set' };

  const failed = Object.values(results).some((r) => r.ok === false);
  if (json) {
    io.out(`${JSON.stringify({ checks: results, clock_skew_seconds: skew, ok: !failed }, null, 2)}\n`);
  } else {
    for (const [name, r] of Object.entries(results)) {
      io.out(`${name.replace('_', ' ')}: ${r.ok === null ? 'not configured' : r.ok ? 'ok' : 'FAILED'} - ${r.detail}\n`);
    }
    if (skew !== null) io.out(`clock skew: ${skew >= 0 ? '+' : ''}${skew} s\n`);
  }
  return failed ? 1 : 0;
}
