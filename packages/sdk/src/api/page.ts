import { WatchTower15Error } from '../core/errors.js';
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

  /** Whether another page follows this one. */
  hasNextPage(): boolean {
    return this.nextCursor !== null;
  }

  /**
   * The page after this one, fetched with the same params and the cursor, after D13's pacing.
   *
   * @throws WatchTower15Error when this is the last page: check `hasNextPage()` first
   */
  async getNextPage(): Promise<Page<T, M>> {
    if (this.nextCursor === null) {
      throw new WatchTower15Error('There is no next page: check `hasNextPage()` before calling `getNextPage()`.');
    }
    await this.pace();
    return this.fetchNext(this.nextCursor);
  }

  /** Every item of this page and of all the pages after it, lazily: the next page is requested only when the current one is used up. */
  async *[Symbol.asyncIterator](): AsyncGenerator<T, void, undefined> {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- the walk moves from page to page
    let page: Page<T, M> = this;
    for (;;) {
      yield* page.data;
      if (page.nextCursor === null) return;
      page = await page.getNextPage();
    }
  }
}

/** The item type of a `Page`. */
export type PageItem<P> = P extends Page<infer T, unknown> ? T : never;

/** What a paged operation returns: `await` it for the first `Page`, or `for await` it for every item, paced (D13). */
export class PagePromise<P extends Page<unknown, unknown>> extends APIPromise<P> implements AsyncIterable<PageItem<P>> {
  async *[Symbol.asyncIterator](): AsyncGenerator<PageItem<P>, void, undefined> {
    const first: Page<unknown, unknown> = await this;
    for await (const item of first) {
      yield item as PageItem<P>;
    }
  }
}
