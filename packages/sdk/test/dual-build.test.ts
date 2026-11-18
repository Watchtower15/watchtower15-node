import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { apiKey } from './helpers.js';

type Build = typeof import('../src/index.js');

async function builds(): Promise<{ esm: Build; cjs: Build }> {
  const esm = (await import(new URL('../dist/index.mjs', import.meta.url).href)) as Build;
  const cjs = createRequire(import.meta.url)(new URL('../dist/index.cjs', import.meta.url).pathname) as Build;
  return { esm, cjs };
}

describe('C11 both builds in one process', () => {
  it('loads the ESM build and the CommonJS build as two copies of each class', async () => {
    const { esm, cjs } = await builds();
    expect(esm.WatchTower15).not.toBe(cjs.WatchTower15);
    expect(esm.VERSION).toBe(cjs.VERSION);
  });

  it("holds an error of one build an instance of the other's class, by the brand", async () => {
    const { esm, cjs } = await builds();
    let fromEsm: unknown;
    try {
      new esm.WatchTower15({ timeout: 0 });
    } catch (error) {
      fromEsm = error;
    }
    expect(fromEsm).toBeInstanceOf(esm.ConfigurationError);
    expect(fromEsm).toBeInstanceOf(cjs.ConfigurationError);
    expect(fromEsm).toBeInstanceOf(cjs.WatchTower15Error);
    expect(fromEsm).not.toBeInstanceOf(cjs.InvalidPayloadError);
    expect(new Error('plain')).not.toBeInstanceOf(cjs.WatchTower15Error);
    expect({}).not.toBeInstanceOf(esm.WatchTower15Error);
  });

  it('shares one secrets store, not enumerable on globalThis, and shows the masked key through either build', async () => {
    const { esm, cjs } = await builds();
    const key = apiKey('9');
    const client = new esm.WatchTower15({ apiKey: key });
    expect(JSON.stringify(client)).not.toContain(key);
    expect(cjs.CredentialFormat.mask(key)).toBe(esm.CredentialFormat.mask(key));
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, Symbol.for('watchtower15.secrets'));
    expect(descriptor?.enumerable).toBe(false);
    expect(Object.getOwnPropertySymbols(globalThis).filter((s) => s === Symbol.for('watchtower15.secrets'))).toHaveLength(1);
  });
});
