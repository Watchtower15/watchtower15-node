import { readFileSync } from 'node:fs';
import { defineConfig } from 'vitest/config';

const manifest = JSON.parse(readFileSync(new URL('./packages/sdk/package.json', import.meta.url), 'utf8')) as { version: string };
const define = { __VERSION__: JSON.stringify(manifest.version) };

export default defineConfig({
  test: {
    projects: [
      { define, test: { name: 'unit', include: ['packages/*/test/**/*.test.ts'] } },
      { define, test: { name: 'integration', include: ['test/integration/**/*.test.ts'], testTimeout: 120_000 } },
    ],
  },
});
