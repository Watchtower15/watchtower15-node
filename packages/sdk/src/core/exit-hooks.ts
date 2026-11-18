type Hook = () => Promise<unknown>;

interface Registry {
  readonly hooks: Set<Hook>;
  armed: boolean;
}

const KEY = Symbol.for('watchtower15.exitHooks');

/** One registry per process, on `globalThis` under `Symbol.for('watchtower15.exitHooks')`, so both builds of the package share one `beforeExit` listener (D2, D18). */
function registry(): Registry {
  const holder = globalThis as unknown as Record<symbol, Registry | undefined>;
  let found = holder[KEY];
  if (found === undefined) {
    found = { hooks: new Set<Hook>(), armed: false };
    Object.defineProperty(globalThis, KEY, { value: found, enumerable: false, writable: false, configurable: true });
  }
  return found;
}

/**
 * Registers a hook to run once when the process is about to exit (`beforeExit`), where `process` exists (none where it is absent, D5). A hook is taken out
 * of the registry as it runs, so it runs once even though its own async work re-arms `beforeExit`. Returns what takes it out again.
 */
export function addExitHook(hook: Hook): () => void {
  const reg = registry();
  reg.hooks.add(hook);
  const proc = (globalThis as unknown as { process?: { once?: (event: string, listener: () => void) => unknown } }).process;
  if (!reg.armed && typeof proc?.once === 'function') {
    reg.armed = true;
    proc.once('beforeExit', () => {
      reg.armed = false;
      const run = [...reg.hooks];
      reg.hooks.clear();
      for (const task of run) {
        void task().catch(() => undefined);
      }
    });
  }
  return () => {
    reg.hooks.delete(hook);
  };
}

/** How many hooks wait (for tests). */
export function pendingExitHooks(): number {
  return registry().hooks.size;
}
