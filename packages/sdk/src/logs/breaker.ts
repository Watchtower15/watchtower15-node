/** A stop the log shipper keeps for a token: the volume stop, or a hold after a failure. */
export interface BreakerEntry {
  untilMs: number;
  reason: 'held' | 'volume_limit';
}

interface Store {
  readonly entries: Map<string, BreakerEntry>;
  readonly reported: Map<string, number>;
}

const KEY = Symbol.for('watchtower15.logBreakers');

/**
 * The breaker, per process and token hash (D19): one store on `globalThis` under `Symbol.for('watchtower15.logBreakers')`, so every shipper of a process (and
 * both builds of the package) stops and resumes together. PHP's per-host file breaker becomes per process, since a Node process is long-lived.
 */
function store(): Store {
  const holder = globalThis as unknown as Record<symbol, Store | undefined>;
  let found = holder[KEY];
  if (found === undefined) {
    found = { entries: new Map(), reported: new Map() };
    Object.defineProperty(globalThis, KEY, { value: found, enumerable: false, writable: false, configurable: true });
  }
  return found;
}

export function readBreaker(hash: string): BreakerEntry | null {
  return store().entries.get(hash) ?? null;
}

export function openBreaker(hash: string, untilMs: number, reason: BreakerEntry['reason']): void {
  store().entries.set(hash, { untilMs, reason });
}

/** Clears the entry only if it is still the probe this caller opened (`probeUntil`): another shipper's newer stop stays. */
export function clearBreaker(hash: string, probeUntil: number): void {
  const entry = store().entries.get(hash);
  if (entry !== undefined && entry.untilMs === probeUntil) store().entries.delete(hash);
}

export function lastReported(hash: string, reason: string): number | null {
  return store().reported.get(`${hash}\n${reason}`) ?? null;
}

export function markReported(hash: string, reason: string, atMs: number): void {
  store().reported.set(`${hash}\n${reason}`, atMs);
}

/** Forgets every stop and report time: for tests. */
export function resetLogBreakers(): void {
  store().entries.clear();
  store().reported.clear();
}
