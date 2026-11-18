import { VERSION } from './version.js';

/** The product token (D7): `watchtower15-node/<version>`, 64 characters at most with its name (SDK 10 D30), so the version is cut to 46. */
const MAX_VERSION = 46;

/** The version as a header token: a leading `v` removed, any character outside `[0-9A-Za-z.+-]` made `-`, cut to 46, `dev` when empty. */
export function sanitizeVersion(raw: string): string {
  const version = raw
    .replace(/^v/, '')
    .replace(/[^0-9A-Za-z.+-]/g, '-')
    .slice(0, MAX_VERSION);
  return version === '' ? 'dev' : version;
}

function majorMinor(version: string): string {
  const [major, minor] = version.split('.');
  return `${major ?? '0'}.${minor ?? '0'}`;
}

/** `node/22.12`, or `bun/<v>`, `deno/<v>` when those globals exist; `unknown/0` where none is (a worker with no `process`). */
export function runtimeToken(): string {
  const g = globalThis as unknown as {
    Bun?: { version?: unknown };
    Deno?: { version?: { deno?: unknown } };
    process?: { versions?: { node?: unknown } };
  };
  if (typeof g.Bun?.version === 'string') return `bun/${majorMinor(g.Bun.version)}`;
  if (typeof g.Deno?.version?.deno === 'string') return `deno/${majorMinor(g.Deno.version.deno)}`;
  if (typeof g.process?.versions?.node === 'string') return `node/${majorMinor(g.process.versions.node)}`;
  return 'unknown/0';
}

/** `watchtower15-node/<version> <runtime>/<major.minor>[ <framework>/<version>][ <appInfo>]` (D7). */
export function buildUserAgent(version: string, runtime: string, framework: string | null, appInfo: string | null): string {
  let header = `watchtower15-node/${sanitizeVersion(version)} ${runtime}`;
  if (framework !== null && framework !== '') header += ` ${framework}`;
  if (appInfo !== null && appInfo !== '') header += ` ${appInfo}`;
  return header;
}

/** The `User-Agent` of this build of the SDK with the given framework and `appInfo`. */
export function userAgentFor(framework: string | null, appInfo: string | null): string {
  return buildUserAgent(VERSION, runtimeToken(), framework, appInfo);
}
