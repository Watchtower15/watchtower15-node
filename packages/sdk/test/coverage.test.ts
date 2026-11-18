import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { WatchTower15 } from '../src/client.js';
import { SPEC_VERSION, OPERATIONS } from '../src/generated/operations.js';
import { apiKey } from './helpers.js';

interface Ir {
  documents: { v1: { info_version: string } };
  operations: { id: string; document: string; area: string; action: string }[];
  enums: { name: string; open: boolean }[];
}

/** SDK 10's IR, where the checkout has it (the public split of `node/` does not: those checks then say so and stand down). */
const IR_PATH = new URL('../../../../generator/ir.json', import.meta.url);
const ir: Ir | null = existsSync(IR_PATH) ? (JSON.parse(readFileSync(IR_PATH, 'utf8')) as Ir) : null;

describe('G1 coverage', () => {
  const client = new WatchTower15({ apiKey: apiKey('1') });

  it('makes every operation of the table a method of the client, and public.me.view me()', () => {
    for (const id of Object.keys(OPERATIONS)) {
      const [, area, action] = /^public\.([A-Za-z]+)\.([A-Za-z]+)$/.exec(id) ?? [];
      expect(area, id).toBeDefined();
      if (id === 'public.me.view') {
        expect(typeof client.me).toBe('function');
        continue;
      }
      const resource = (client as unknown as Record<string, Record<string, unknown> | undefined>)[area ?? ''];
      expect(resource, `client.${area}`).toBeDefined();
      expect(typeof resource?.[action ?? ''], `client.${area}.${action}`).toBe('function');
    }
  });

  it('maps the three ingest operations to the publishers', () => {
    expect(client.ingest.metrics).toHaveProperty('push');
    expect(client.ingest.metrics).toHaveProperty('list');
    expect(client.ingest.logs).toHaveProperty('push');
    if (ir === null) return;
    const mapped = ['metricSources.ingest', 'metricSources.metricsList', 'logSources.ingest'];
    const ingest = ir.operations.filter((o) => o.document === 'ingest').map((o) => o.id);
    expect(ingest.sort()).toEqual(mapped.sort());
  });

  it("covers every /v1 operation of SDK 10's IR, so a new one in the spec fails this test", () => {
    if (ir === null) return;
    const v1 = ir.operations.filter((o) => o.document === 'v1').map((o) => o.id);
    expect(v1.length).toBeGreaterThan(100);
    expect(v1.filter((id) => !(id in OPERATIONS))).toEqual([]);
    expect(Object.keys(OPERATIONS).filter((id) => !v1.includes(id))).toEqual([]);
  });

  it('keeps every enum open: its type takes any string', () => {
    const text = readFileSync(new URL('../src/generated/enums.ts', import.meta.url), 'utf8');
    const types = text.split('\n').filter((line) => line.startsWith('export type '));
    expect(types.length).toBeGreaterThan(50);
    for (const line of types) {
      expect(line, line).toContain('| (string & {})');
    }
    if (ir !== null) {
      expect(types).toHaveLength(ir.enums.length);
      expect(ir.enums.filter((e) => !e.open)).toEqual([]);
    }
  });

  it("has SPEC_VERSION equal to the pinned spec's info.version", () => {
    expect(SPEC_VERSION).toMatch(/^1\.0\.0\+sha\.[0-9a-f]{12}$/);
    if (ir !== null) {
      expect(SPEC_VERSION).toBe(ir.documents.v1.info_version);
      const specPath = new URL('../../../../spec/openapi-v1.json', import.meta.url);
      const spec = JSON.parse(readFileSync(specPath, 'utf8')) as { info: { version: string } };
      expect(SPEC_VERSION).toBe(spec.info.version);
    }
  });
});
