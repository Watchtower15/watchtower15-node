import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { VERSION } from '../src/core/version.js';

describe('VERSION', () => {
  it("is the manifest's version, inlined at build", () => {
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
    expect(VERSION).toBe(manifest.version);
  });

  it('is X.Y.Z', () => {
    expect(VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });
});
