// The published smoke (Plan WT15-SDK-00013 §3.6): run in a scratch project that has installed the four packages (from npm, or from the packed tarballs). Offline
// checks first; with WT15_API_KEY set, a read-only walk of the live API. It reads the IR from the file WT15_SMOKE_IR names, never from the package, and prints
// statuses and counts only: no credential, no body.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';

const failures = [];
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'ok' : 'FAILED'} ${name}${detail === '' ? '' : `: ${detail}`}`);
  if (!ok) failures.push(name);
};

const irFile = process.env.WT15_SMOKE_IR;
if (irFile === undefined || irFile === '') {
  console.error('published-smoke: WT15_SMOKE_IR is not set: the smoke reads the IR from the file that variable names');
  process.exit(2);
}
let ir;
try {
  ir = JSON.parse(readFileSync(irFile, 'utf8'));
} catch {
  console.error(`published-smoke: WT15_SMOKE_IR (${irFile}) cannot be read`);
  process.exit(2);
}

const require = createRequire(`${process.cwd()}/smoke.mjs`);
const packages = ['@watchtower15/sdk', '@watchtower15/pino', '@watchtower15/winston', '@watchtower15/nestjs'];
for (const name of packages) {
  try {
    const esm = await import(name);
    check(`import ${name}`, Object.keys(esm).length > 0);
    const cjs = require(name);
    check(`require ${name}`, Object.keys(cjs).length > 0);
  } catch (error) {
    check(`import and require ${name}`, false, String(error?.message ?? error).slice(0, 160));
  }
}

const sdk = await import('@watchtower15/sdk');
const client = new sdk.WatchTower15();
const v1 = ir.operations.filter((o) => o.document === 'v1');
const areas = [...new Set(v1.map((o) => o.area))];
for (const area of areas) {
  if (area === 'me') check('client.me is a function', typeof client.me === 'function');
  else check(`client.${area} is an object`, typeof client[area] === 'object' && client[area] !== null);
}
check('client.scans.waitUntilFinished is a function', typeof client.scans.waitUntilFinished === 'function');
try {
  await client.request('GET', '/me');
  check('request() with no key throws', false);
} catch (error) {
  check(
    'request() with no key throws ConfigurationError naming WT15_API_KEY',
    error instanceof sdk.ConfigurationError && String(error.message).includes('WT15_API_KEY'),
  );
}
try {
  const out = execFileSync(
    process.execPath,
    [require.resolve('@watchtower15/sdk/package.json').replace(/package\.json$/, 'dist/cli.mjs'), '--version'],
    { encoding: 'utf8' },
  );
  check('the CLI prints its version', /^watchtower15-node\/\S+ node\/\d+\.\d+ \(spec 1\.0\.0\+sha\.[0-9a-f]{12}\)\s*$/.test(out));
} catch (error) {
  check('the CLI prints its version', false, String(error?.message ?? error).slice(0, 120));
}

if (process.env.WT15_API_KEY !== undefined && process.env.WT15_API_KEY !== '') {
  const live = sdk.WatchTower15.fromEnvironment();
  try {
    const { response } = await live.me().withResponse();
    check('live me()', response.status === 200, `HTTP ${response.status}`);
    let lists = 0;
    for (const op of v1.filter(
      (o) => o.method === 'GET' && o.paged && o.path_params.length === 0 && !o.query_params.some((q) => q.required === true),
    )) {
      const page = await live[op.area][op.action]({ limit: 1 });
      lists += 1;
      if (!Array.isArray(page.data)) check(`${op.id} answers a page`, false);
    }
    check('every GET list with no required parameter answered', lists > 0, `${lists} lists`);
    let items = 0;
    for await (const server of live.servers.list({ limit: 1 })) {
      items += server === undefined ? 0 : 1;
      if (items === 3) break;
    }
    check('servers.list by for await gave items', items > 0, `${items} item(s)`);
    const envelope = await live.request('GET', '/me');
    check('request GET /me', typeof envelope === 'object' && envelope !== null && 'data' in envelope);
  } catch (error) {
    check('the live walk', false, `${error?.constructor?.name ?? 'Error'} (HTTP ${error?.status ?? '-'})`);
  }
}

console.log(`published-smoke: ${failures.length === 0 ? 'passed' : `FAILED (${failures.length})`}`);
process.exit(failures.length === 0 ? 0 : 1);
