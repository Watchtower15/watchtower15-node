import { readFileSync } from 'node:fs';
import { defineConfig, type UserConfig } from 'tsdown';

const manifest = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string };

const config: UserConfig = defineConfig({
  entry: { index: 'src/index.ts', testing: 'src/testing/index.ts', cli: 'src/cli/index.ts' },
  format: ['esm', 'cjs'],
  platform: 'node',
  target: 'node22.12',
  dts: true,
  clean: true,
  define: { __VERSION__: JSON.stringify(manifest.version) },
});

export default config;
