// Compiles the consumer fixtures with TypeScript 5.0, 6 and 7.0 under each resolution the package serves (D2, D3): node10 on 5.0 only (6 deprecates it, 7.0 drops it).
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = fileURLToPath(new URL('.', import.meta.url));
const runs = [
  ['typescript-5.0', ['node10', 'nodenext', 'bundler']],
  ['typescript-6', ['nodenext', 'bundler']],
  ['typescript-7', ['nodenext', 'bundler']],
];
let failed = 0;
for (const [alias, resolutions] of runs) {
  const tsc = join(dirname(require.resolve(`${alias}/package.json`)), 'bin', 'tsc');
  for (const resolution of resolutions) {
    try {
      execFileSync(process.execPath, [tsc, '-p', `${here}tsconfig.${resolution}.json`], { stdio: 'pipe' });
      console.log(`types: ${alias} ${resolution}: ok`);
    } catch (error) {
      failed += 1;
      console.error(`types: ${alias} ${resolution}: FAILED\n${String(error.stdout ?? '')}${String(error.stderr ?? '')}`);
    }
  }
}
process.exit(failed === 0 ? 0 : 1);
