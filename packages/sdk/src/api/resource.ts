import type { Clock } from '../core/clock.js';
import type { APIPromise } from '../http/api-promise.js';
import type { Page, PagePromise } from './page.js';
import type { RequestOptions, WriteRequestOptions } from './types.js';

/**
 * What a generated resource calls (D25's seam): implemented by the operations runner (`src/api/operations.ts`), never by the client's class, so nothing
 * generated imports `src/client.ts`.
 */
export interface OperationRunner {
  /** The client's clock (D33): the waiter reads and sleeps on it. */
  readonly clock: Clock;
  call<T>(
    operationId: string,
    pathIds: readonly string[],
    params: object | undefined,
    options: RequestOptions | WriteRequestOptions | undefined,
  ): APIPromise<T>;
  page<T, M = unknown>(
    operationId: string,
    pathIds: readonly string[],
    params: object | undefined,
    options: RequestOptions | undefined,
  ): PagePromise<Page<T, M>>;
}

/** The base of every generated resource class. */
export class APIResource {
  protected readonly runner: OperationRunner;

  constructor(runner: OperationRunner) {
    this.runner = runner;
  }

  protected _call<T>(
    operationId: string,
    pathIds: readonly string[],
    params: object | undefined,
    options: RequestOptions | WriteRequestOptions | undefined,
  ): APIPromise<T> {
    return this.runner.call<T>(operationId, pathIds, params, options);
  }

  protected _page<T, M = unknown>(
    operationId: string,
    pathIds: readonly string[],
    params: object | undefined,
    options: RequestOptions | undefined,
  ): PagePromise<Page<T, M>> {
    return this.runner.page<T, M>(operationId, pathIds, params, options);
  }
}
