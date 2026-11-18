import type { APIPromise } from '../http/api-promise.js';
import type { Page, PagePromise } from './page.js';
import type { OperationRunner } from './resource.js';
import type { RequestOptions, WriteRequestOptions } from './types.js';

/** Runs the generated operations (D9, D12, D13): path and query encoding, keys, policies, paging. Row 4.1 fills the bodies. */
export class OperationsRunner implements OperationRunner {
  call<T>(
    operationId: string,
    pathIds: readonly string[],
    params: object | undefined,
    options: RequestOptions | WriteRequestOptions | undefined,
  ): APIPromise<T> {
    void operationId;
    void pathIds;
    void params;
    void options;
    throw new Error('not implemented');
  }

  page<T, M = unknown>(
    operationId: string,
    pathIds: readonly string[],
    params: object | undefined,
    options: RequestOptions | undefined,
  ): PagePromise<Page<T, M>> {
    void operationId;
    void pathIds;
    void params;
    void options;
    throw new Error('not implemented');
  }
}
