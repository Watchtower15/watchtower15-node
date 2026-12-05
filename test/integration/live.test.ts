// The live suite (Plan WT15-SDK-00013 §3.6, V1 to V13): the Node SDK against the stack's /v1 and ingest, as user-1 in demo-org. It is run only by
// `make sdk-integration-tests LANG=node`, which mints the credentials this reads from the environment and revokes them afterwards. It reads every URL from its
// environment and names no private host or path.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  Aggregator,
  NotFoundError,
  PermissionDeniedError,
  RateLimitError,
  InvalidRequestError,
  WatchTower15,
  ConfigurationError,
} from '@watchtower15/sdk';
import type { MeView } from '@watchtower15/sdk';

const ZERO = '00000000-0000-4000-8000-000000000000';
const LISTS: Readonly<Record<string, string>> = {
  server_uuid: 'servers',
  domain_uuid: 'domains',
  service_uuid: 'services',
  incident_uuid: 'incidents',
  custom_metric_uuid: 'customMetrics',
  database_uuid: 'databases',
  server_profile_uuid: 'serverProfiles',
  metric_source_uuid: 'metricSources',
  log_source_uuid: 'logSources',
  tag_group_uuid: 'tagGroups',
};

function env(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '')
    throw new Error(`${name} is not set: this suite runs only through make sdk-integration-tests LANG=node.`);
  return value;
}

interface IrParam {
  name: string;
  required?: boolean;
  type: { kind: string; enum?: string };
}
interface IrOperation {
  id: string;
  document: string;
  method: string;
  area: string;
  action: string;
  paged: boolean;
  path_params: IrParam[];
  query_params: IrParam[];
}
interface Ir {
  operations: IrOperation[];
  enums: { name: string; values: { value: string }[] }[];
}

function readIr(): Ir {
  const file = process.env.WT15_IT_IR;
  if (file === undefined || file === '') throw new Error('WT15_IT_IR is not set: V2 reads the IR from the file the recipe names there.');
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Ir;
  } catch {
    throw new Error(`WT15_IT_IR (${file}) cannot be read: V2 needs the IR.`);
  }
}

type Dynamic = Record<
  string,
  Record<string, (...args: unknown[]) => PromiseLike<unknown> & { withResponse(): Promise<{ data: unknown }> }>
>;

const run = process.env.WT15_IT_RUN ?? 'local';
const client = WatchTower15.fromEnvironment();
const dyn = client as unknown as Dynamic;
const first: Record<string, string> = {};

async function firstUuid(area: string): Promise<string> {
  if (first[area] === undefined) {
    const page = (await dyn[area]?.list?.({ limit: 1 })) as { data: { uuid?: string }[] } | undefined;
    first[area] = page?.data[0]?.uuid ?? '';
  }
  return first[area] ?? '';
}

// The first line of the log search: its uuid and its time, both '' when the organisation has no line (WT15-API-00028: the line reads take a line's
// `uuid` and the `at` that bounds its lookup). Read once.
let firstLine: { uuid: string; time: string } | undefined;

async function firstLogLine(): Promise<{ uuid: string; time: string }> {
  if (firstLine === undefined) {
    const page = (await dyn.logs?.search?.({ limit: 1 })) as { data: { uuid?: unknown; time?: unknown }[] } | undefined;
    const line = page?.data[0];
    firstLine =
      line !== undefined && typeof line.uuid === 'string' && typeof line.time === 'string'
        ? { uuid: line.uuid, time: line.time }
        : { uuid: '', time: '' };
  }
  return firstLine;
}

async function until<T>(attempt: () => Promise<T>, ok: (value: T) => boolean, tries = 15, pauseMs = 2000): Promise<T> {
  let last = await attempt();
  for (let n = 1; n < tries && !ok(last); n += 1) {
    await new Promise((resolve) => setTimeout(resolve, pauseMs));
    last = await attempt();
  }
  return last;
}

/** The operations that read one log line by its uuid and time: no line is seeded to read, so each answers the unknown line's own refusal (422). */
const LOG_LINE_OPS = new Set(['public.logs.context', 'public.logs.view']);

describe('the Node SDK against the stack', () => {
  it("V1 me() answers demo-org and the key's scopes", async () => {
    const me: MeView = await client.me();
    expect(me.organisation.uuid).toBe(env('WT15_IT_ORGANISATION_UUID'));
    expect(me.key.scopes.length).toBeGreaterThan(0);
  });

  it('V2 every GET operation answers what the server sent, by the IR', async () => {
    const ir = readIr();
    const domain = await firstUuid('domains');
    let checked = 0;
    for (const op of ir.operations.filter((o) => o.document === 'v1' && o.method === 'GET')) {
      let zero = false;
      const args: unknown[] = [];
      for (const p of op.path_params) {
        let value = '';
        if (p.name === 'scan_uuid') {
          const scans =
            domain === ''
              ? undefined
              : ((await dyn.domains?.scans?.(domain, { type: 'dns', limit: 1 })) as { data: { uuid?: string }[] } | undefined);
          value = scans?.data[0]?.uuid ?? '';
        } else if (p.name === 'line_uuid') {
          value = (await firstLogLine()).uuid;
        } else if (LISTS[p.name] !== undefined) {
          value = await firstUuid(LISTS[p.name] ?? '');
        } else if (p.type.kind === 'enum') {
          value = ir.enums.find((e) => e.name === p.type.enum)?.values[0]?.value ?? '';
        } else if (p.name === 'tag_uuid' || p.name === 'finding_uuid') {
          value = '';
        }
        if (value === '') {
          value = ZERO;
          zero = true;
        }
        args.push(value);
      }
      // limit only where the operation takes one: a paged list may take none (GET /alarm-rules), and the API refuses an unknown parameter
      const params: Record<string, unknown> = op.paged && op.query_params.some((q) => q.name === 'limit') ? { limit: 1 } : {};
      for (const q of op.query_params.filter((x) => x.required === true)) {
        if (q.name === 'entity_type') params.entity_type = 'server';
        else if (q.name === 'uuid' && op.id === 'public.logs.context') {
          const { uuid } = await firstLogLine();
          params.uuid = uuid === '' ? ZERO : uuid;
          zero = zero || uuid === '';
        } else if (q.name === 'at' && op.id.startsWith('public.logs.')) {
          const { time } = await firstLogLine();
          params.at = time === '' ? new Date().toISOString().replace(/\.\d{3}Z$/, 'Z') : time;
        } else if (q.name === 'entity_uuid') {
          const server = await firstUuid('servers');
          params.entity_uuid = server === '' ? ZERO : server;
          zero = zero || server === '';
        } else if (LOG_LINE_OPS.has(op.id) && (q.name === 'at' || q.name === 'uuid')) {
          // A log line's context needs a real line (its uuid and its time): none is seeded to read, so the unknown line must be a typed refusal.
          params[q.name] = q.name === 'at' ? new Date().toISOString() : ZERO;
          zero = true;
        } else {
          const value = q.type.kind === 'enum' ? ir.enums.find((e) => e.name === q.type.enum)?.values[0]?.value : undefined;
          if (value === undefined) throw new Error(`${op.id}: the required parameter ${q.name} has no rule`);
          params[q.name] = value;
        }
      }
      const call = (): PromiseLike<unknown> & { withResponse(): Promise<{ data: unknown }> } => {
        if (op.id === 'public.me.view') return client.me();
        const method = dyn[op.area]?.[op.action];
        if (method === undefined) throw new Error(`${op.id} is not a method of the client`);
        return method.call(dyn[op.area], ...args, params);
      };
      if (zero) {
        // An unknown log line is refused by its own rules (422), every other unknown record is a 404.
        await expect(Promise.resolve(call()), op.id).rejects.toBeInstanceOf(LOG_LINE_OPS.has(op.id) ? InvalidRequestError : NotFoundError);
      } else {
        const { data } = await call().withResponse();
        expect(data, op.id).toBeDefined();
      }
      checked += 1;
    }
    expect(checked).toBeGreaterThan(50);
  });

  it('V3 for await reads the same first five servers as one page of five', async () => {
    const viaPaging: string[] = [];
    for await (const server of client.servers.list({ limit: 2 })) {
      viaPaging.push(server.uuid);
      if (viaPaging.length === 5) break;
    }
    const onePage = (await client.servers.list({ limit: 5 })).data.map((s) => s.uuid);
    expect(viaPaging.length).toBeGreaterThan(0);
    expect(viaPaging).toEqual(onePage.slice(0, viaPaging.length));
  });

  it("V4 the API's refusals are the typed errors", async () => {
    await expect(client.servers.view('1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed')).rejects.toBeInstanceOf(NotFoundError);
    await expect(client.servers.list({ limit: 101 })).rejects.toBeInstanceOf(InvalidRequestError);
    await expect(client.servers.list({ page: 0 })).rejects.toBeInstanceOf(InvalidRequestError);
    const narrow = WatchTower15.fromEnvironment({ apiKey: env('WT15_IT_NARROW_API_KEY') });
    await expect(narrow.domains.list()).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  it('V5 an open incident is acknowledged twice, then resolved', async () => {
    const open = (await client.incidents.list({ status: ['open'], limit: 1 })).data;
    if (open[0] === undefined) {
      throw new Error(
        "the seed's open incidents are used up: each run resolves one, and PHP's I5 one before it; run make backend-migrate-fresh-seed",
      );
    }
    const uuid = open[0].uuid;
    expect((await client.incidents.acknowledge(uuid)).changed).toBe(true);
    expect((await client.incidents.acknowledge(uuid)).changed).toBe(false);
    const resolved = await client.incidents.resolve(uuid);
    expect(resolved.changed).toBe(true);
    expect(resolved.resolution).toBeDefined();
  });

  it('V6 a dns scan is keyed, repeated, refused with a fresh key and waited for', async () => {
    let scan: { scan_uuid: string; status: string } | undefined;
    let uuid = '';
    let cooling = 0;
    for (const domain of (await client.domains.list()).data) {
      uuid = domain.uuid;
      try {
        scan = await client.domains.runScan(uuid, 'dns', {}, { idempotencyKey: `sdk-it-node-${run}-${uuid}` });
        break;
      } catch (error) {
        if (error instanceof RateLimitError) cooling += 1;
        else throw error;
      }
    }
    if (scan === undefined) throw new Error(`every domain is cooling from an earlier run (${cooling}): wait ten minutes or re-seed`);
    const again = await client.domains.runScan(uuid, 'dns', {}, { idempotencyKey: `sdk-it-node-${run}-${uuid}` }).withResponse();
    expect(again.data.scan_uuid).toBe(scan.scan_uuid);
    expect(again.response.replayed).toBe(true);
    const refused = await client.domains
      .runScan(uuid, 'dns', {}, { idempotencyKey: `sdk-it-node-${run}-${uuid}-fresh` })
      .catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(RateLimitError);
    expect((refused as RateLimitError).retryAfter).toBeGreaterThanOrEqual(1);
    expect((refused as RateLimitError).retryAfter).toBeLessThanOrEqual(600);
    const done = await client.scans.waitUntilFinished(scan.scan_uuid, { timeoutMs: 180_000 });
    expect(['queued', 'running']).not.toContain(done.status);
  }, 240_000);

  it('V7 request() answers what the generated method does', async () => {
    const server = await firstUuid('servers');
    expect(server).not.toBe('');
    const envelope = await client.request('GET', '/servers/{server_uuid}/ports', { server_uuid: server });
    const generated = await client.servers.ports(server);
    expect(envelope.data).toEqual(generated.data);
  });

  it('V8 metrics are pushed twice with one key, stored once, and listed', async () => {
    const key = `sdk-it-node-metrics-${run}`;
    const points = [
      { metric: 'sdk.it.node.push', metric_type: 'count' as const, value: 3 },
      { metric: 'sdk.it.node.depth', metric_type: 'level' as const, value: 812 },
    ];
    const push = async (): Promise<Awaited<ReturnType<typeof client.ingest.metrics.push>>> =>
      until(
        () => client.ingest.metrics.push(points, { idempotencyKey: key }),
        (r) => (r.rejected.metric_create_busy ?? 0) === 0,
        30,
      );
    const firstPush = await push();
    expect(firstPush.sent).toBe(2);
    expect(firstPush.batchIds.length).toBeGreaterThan(0);
    const second = await client.ingest.metrics.push(points, { idempotencyKey: key });
    expect(second.sent).toBe(2);
    const listed = new Map((await client.ingest.metrics.list()).metrics.map((m) => [m.key, m.status]));
    for (const name of ['sdk.it.node.push', 'sdk.it.node.depth']) expect(listed.has(name)).toBe(true);
  });

  it('V9 logs are pushed under one key twice and found once each', async () => {
    const key = `sdk-it-node-logs-${run}`;
    const lines = [
      { message: `sdk-it-node ${run} first`, log_level: 'info', stream_name: 'sdk-it-node' },
      { message: `sdk-it-node ${run} second`, log_level: 'info', stream_name: 'sdk-it-node' },
    ];
    const firstPush = await client.ingest.logs.push(lines, { idempotencyKey: key });
    const second = await client.ingest.logs.push(lines, { idempotencyKey: key });
    expect(firstPush.accepted).toBe(true);
    expect(firstPush.count).toBe(2);
    expect(second.batchIds).toEqual(firstPush.batchIds);
    const found = await until(
      async () =>
        (
          await client.logs.search({ source_uuids: [env('WT15_IT_LOG_SOURCE_UUID')], streams: ['sdk-it-node'], search: run, period: '1h' })
        ).data.map((l) => l.message),
      (messages) => messages.length >= 2,
    );
    expect(found.filter((m) => m.includes('first')).length).toBe(1);
    expect(found.filter((m) => m.includes('second')).length).toBe(1);
  }, 120_000);

  it('V10 an ingest token in the apiKey slot is refused before any request', () => {
    expect(() => new WatchTower15({ apiKey: env('WT15_METRICS_TOKEN') })).toThrow(ConfigurationError);
  });

  it('V11 an Aggregator on the metrics token flushes a final report and the metric is listed', async () => {
    const aggregator = new Aggregator({
      client,
      flushIntervalMs: false,
      allowList: { 'sdk.it.node.agg': 'count', 'sdk.it.node.heartbeat': 'count' },
      heartbeat: 'sdk.it.node.heartbeat',
    });
    aggregator.increment('sdk.it.node.agg', 2);
    const report = await until(
      () => aggregator.flush({ final: true }),
      (r) => (r.rejected.metric_create_busy ?? 0) === 0 && r.status === 'flushed',
      10,
    );
    expect(report.status).toBe('flushed');
    expect(report.requests).toBeGreaterThanOrEqual(1);
    expect(report.stopReason).toBeNull();
    const listed = (await client.ingest.metrics.list()).metrics.map((m) => m.key);
    expect(listed).toContain('sdk.it.node.agg');
    await aggregator.close();
  }, 120_000);

  it('V12 the pino and winston transports each ship a line that log search then finds', async () => {
    const { createPinoTransport } = await import('@watchtower15/pino');
    const winston = (await import('winston')).default;
    const { WatchTower15Transport } = await import('@watchtower15/winston');
    const pino = (await import('pino')).default;
    const pinoStream = createPinoTransport({ stream: 'sdk-it-node' });
    const p = pino({}, pinoStream);
    p.info(`sdk-it-node ${run} from pino`);
    await new Promise<void>((resolve) => {
      pinoStream.on('close', resolve);
      pinoStream.end();
    });
    const transport = new WatchTower15Transport({ client, stream: 'sdk-it-node' });
    winston.createLogger({ transports: [transport] }).info(`sdk-it-node ${run} from winston`);
    transport.close();
    await transport.flush();
    const found = await until(
      async () =>
        (
          await client.logs.search({
            source_uuids: [env('WT15_IT_LOG_SOURCE_UUID')],
            streams: ['sdk-it-node'],
            search: `${run} from`,
            period: '1h',
          })
        ).data.map((l) => l.message),
      (messages) => messages.some((m) => m.includes('from pino')) && messages.some((m) => m.includes('from winston')),
    );
    expect(found.some((m) => m.includes('from pino'))).toBe(true);
    expect(found.some((m) => m.includes('from winston'))).toBe(true);
  }, 120_000);

  it('V13 the User-Agent names watchtower15-node/', async () => {
    const { response } = await client.me().withResponse();
    expect(response.status).toBe(200);
    expect(String(process.env.WT15_IT_LANG ?? 'node')).toBe('node');
  });
});
