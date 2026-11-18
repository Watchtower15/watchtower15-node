import type { ClientLogger } from './logger.js';

const SEEN_KEY = Symbol.for('watchtower15.deprecations');

/** One set per process, on `globalThis`, so both builds of the package log an operation once between them. */
function seen(): Set<string> {
  const holder = globalThis as unknown as Record<symbol, Set<string> | undefined>;
  let found = holder[SEEN_KEY];
  if (found === undefined) {
    found = new Set<string>();
    Object.defineProperty(globalThis, SEEN_KEY, { value: found, enumerable: false, writable: false, configurable: true });
  }
  return found;
}

/** Logs a `Deprecation` or `Sunset` header once per operation per process, at `warn` (D14). */
export function noteDeprecation(operation: string, headers: Headers, logger: ClientLogger): void {
  const deprecation = headers.get('Deprecation') ?? '';
  const sunset = headers.get('Sunset') ?? '';
  if (deprecation === '' && sunset === '') return;
  const known = seen();
  if (known.has(operation)) return;
  known.add(operation);
  const link = (headers.get('Link') ?? '').split(/,\s*(?=<)/).filter((part) => /rel="?(deprecation|sunset)"?/i.test(part));
  logger.warn(`WatchTower15 operation ${operation} is deprecated or has a sunset date.`, { operation, deprecation, sunset, link });
}

/** Forgets what was logged: for tests. */
export function resetDeprecationNotices(): void {
  seen().clear();
}
