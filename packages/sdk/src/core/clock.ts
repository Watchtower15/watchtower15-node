/** The clock seam's key (D33): not public API, named only on the handbook page. */
export const CLOCK_KEY: symbol = Symbol.for('watchtower15.clock');

/** What the SDK reads of time and waits with (D33): every wait goes through `sleep`, every time it reads through `now`. */
export interface Clock {
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

/** `Date.now` and an abortable `setTimeout`, unref'd where the timer has `unref`. */
export const systemClock: Clock = {
  now: (): number => Date.now(),
  sleep: (ms: number, signal?: AbortSignal): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      if (signal?.aborted === true) {
        reject(signal.reason as Error);
        return;
      }
      const onAbort = (): void => {
        clearTimeout(timer);
        reject(signal?.reason as Error);
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      (timer as { unref?: () => void }).unref?.();
      signal?.addEventListener('abort', onAbort, { once: true });
    }),
};
