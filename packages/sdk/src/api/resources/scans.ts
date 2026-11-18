import type { ScansView } from '../../generated/models/ScansView.js';
import { Scans as GeneratedScans } from '../../generated/resources/scans.js';

/** What `client.scans.waitUntilFinished()` takes (D15). */
export interface WaitUntilFinishedOptions {
  /** How long to wait for the scan to finish, in milliseconds: 0 or more; 120000 when absent. */
  timeoutMs?: number;
  /** The pause between two polls, in milliseconds: more than 0; 5000 when absent. */
  pollIntervalMs?: number;
}

/** The generated `scans` resource and the waiter (D15, D25's seam): row 4.3 fills it. */
export class Scans extends GeneratedScans {
  /** Polls the scan until its `status` is neither `queued` nor `running`, else `WaiterTimeoutError`. */
  waitUntilFinished(scanUuid: string, options?: WaitUntilFinishedOptions): Promise<ScansView> {
    void scanUuid;
    void options;
    throw new Error('not implemented');
  }
}
