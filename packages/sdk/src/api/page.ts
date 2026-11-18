import { APIPromise } from '../http/api-promise.js';
import type { ResponseInfo } from '../http/response-info.js';

/** What the runner hands a `Page`: its rows, the cursor, the answer's facts and how to fetch the next page. */
export interface PageInit<T, M> {
  readonly data: readonly T[];
  readonly nextCursor: string | null;
  readonly total: number | null;
  readonly meta: M;
  readonly response: ResponseInfo;
  readonly fetchNext: (cursor: string) => Promise<Page<T, M>>;
  /** Waits, or throws, as D13's pacing says, before the next page is fetched. */
  readonly pace: () => Promise<void>;
}

/** One page of a list (D13): `data`, `nextCursor`, `total`, `meta`, `hasNextPage()` and `getNextPage()`; `for await` walks this page and every later one. */
export class Page<T, M = unknown> implements AsyncIterable<T> {
  readonly data: readonly T[];
  readonly nextCursor: string | null;
  readonly total: number | null;
  readonly meta: M;
  readonly response: ResponseInfo;
  private readonly fetchNext: (cursor: string) => Promise<Page<T, M>>;
  private readonly pace: () => Promise<void>;

  constructor(init: PageInit<T, M>) {
    this.data = init.data;
    this.nextCursor = init.nextCursor;
    this.total = init.total;
    this.meta = init.meta;
    this.response = init.response;
    this.fetchNext = init.fetchNext;
    this.pace = init.pace;
  }

  hasNextPage(): boolean {
    void this.fetchNext;
    void this.pace;
    throw new Error('not implemented');
  }

  getNextPage(): Promise<Page<T, M>> {
    throw new Error('not implemented');
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    throw new Error('not implemented');
  }
}

/** The item type of a `Page`. */
export type PageItem<P> = P extends Page<infer T, unknown> ? T : never;

/** What a paged operation returns: `await` it for the first `Page`, or `for await` it for every item, paced (D13). */
export class PagePromise<P extends Page<unknown, unknown>> extends APIPromise<P> implements AsyncIterable<PageItem<P>> {
  [Symbol.asyncIterator](): AsyncIterator<PageItem<P>> {
    throw new Error('not implemented');
  }
}
