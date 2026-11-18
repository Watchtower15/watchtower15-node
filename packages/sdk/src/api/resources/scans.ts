import { ConfigurationError, WaiterTimeoutError } from '../../core/errors.js';
import type { ScansView } from '../../generated/models/ScansView.js';
import { Scans as GeneratedScans } from '../../generated/resources/scans.js';

/** What `client.scans.waitUntilFinished()` takes (D15). */
export interface WaitUntilFinishedOptions {
  /** How long to wait for the scan to finish, in milliseconds: 0 or more; 120000 when absent. */
  timeoutMs?: number;
  /** The pause between two polls, in milliseconds: more than 0; 5000 when absent. */
  pollIntervalMs?: number;
}

/** The generated `scans` resource and the waiter (D15, D25's seam). */
export class Scans extends GeneratedScans {
  /**
   * Polls the scan until its `status` is neither `queued` nor `running`, then returns it; a status this SDK does not know ends the wait too.
   *
   * @throws ConfigurationError before the first poll, for a `pollIntervalMs` of 0 or less or a negative `timeoutMs`
   * @throws WaiterTimeoutError past `timeoutMs`, carrying the last scan as `scan`
   */
  async waitUntilFinished(scanUuid: string, options: WaitUntilFinishedOptions = {}): Promise<ScansView> {
    const timeoutMs = options.timeoutMs ?? 120_000;
    const pollIntervalMs = options.pollIntervalMs ?? 5000;
    if (typeof pollIntervalMs !== 'number' || !(pollIntervalMs > 0)) {
      throw new ConfigurationError('`pollIntervalMs` must be more than 0.', 'pollIntervalMs');
    }
    if (typeof timeoutMs !== 'number' || !(timeoutMs >= 0)) {
      throw new ConfigurationError('`timeoutMs` must not be negative.', 'timeoutMs');
    }
    const { clock } = this.runner;
    const deadline = clock.now() + timeoutMs;
    for (;;) {
      const { data: scan, response } = await this.view(scanUuid).withResponse();
      if (scan.status !== 'queued' && scan.status !== 'running') {
        return scan;
      }
      if (clock.now() + pollIntervalMs > deadline) {
        throw new WaiterTimeoutError(`The scan ${scanUuid} was still ${scan.status} after ${timeoutMs} ms.`, scan, response);
      }
      await clock.sleep(pollIntervalMs);
    }
  }
}
