import { WatchTower15Error } from '../core/errors.js';
import { APIPromise } from '../http/api-promise.js';
import type { ResponseInfo } from '../http/response-info.js';

/**
 * What the runner hands a `Page`: its rows, the paging fields, the answer's facts and how to fetch the next page. A page list answers `currentPage`,
 * `perPage` and `lastPage` (its next page is asked for by `page`); a time list answers `nextCursor` (sent back as `cursor`). The other form's fields are null.
 */
export interface PageInit<T, M> {
  readonly data: readonly T[];
  readonly nextCursor: string | null;
  readonly currentPage?: number | null;
  readonly perPage?: number | null;
  readonly lastPage?: number | null;
  readonly total: number | null;
  readonly meta: M;
  readonly response: ResponseInfo;
  /** The next page: by its cursor on a time list (a string), by its number on a page list (a number). */
  readonly fetchNext: (next: string | number) => Promise<Page<T, M>>;
  /** Waits, or throws, as D13's pacing says, before the next page is fetched. */
  readonly pace: () => Promise<void>;
}

/**
 * One page of a list (D13): `data`, `total`, `meta`, the paging fields, `hasNextPage()` and `getNextPage()`; `for await` walks this page and every later one.
 * A page list (`currentPage`, `perPage`, `lastPage`) is followed by `page` up to `lastPage`; a time list (log search, a service's scans and runs) by its
 * `nextCursor`, sent back as `cursor`.
 */
export class Page<T, M = unknown> implements AsyncIterable<T> {
  readonly data: readonly T[];
  /** The cursor of the next page on a time list; null on its last page and on a page list. */
  readonly nextCursor: string | null;
  /** The page this answer holds, from 1, on a page list; null on a time list. */
  readonly currentPage: number | null;
  /** How many items a page holds, on a page list; null on a time list. */
  readonly perPage: number | null;
  /** The last page, at least 1, on a page list; null on a time list. */
  readonly lastPage: number | null;
  readonly total: number | null;
  readonly meta: M;
  readonly response: ResponseInfo;
  private readonly fetchNext: (next: string | number) => Promise<Page<T, M>>;
  private readonly pace: () => Promise<void>;

  constructor(init: PageInit<T, M>) {
    this.data = init.data;
    this.nextCursor = init.nextCursor;
    this.currentPage = init.currentPage ?? null;
    this.perPage = init.perPage ?? null;
    this.lastPage = init.lastPage ?? null;
    this.total = init.total;
    this.meta = init.meta;
    this.response = init.response;
    this.fetchNext = init.fetchNext;
    this.pace = init.pace;
  }

  /** Whether another page follows this one. */
  hasNextPage(): boolean {
    return this.next() !== null;
  }

  /**
   * The page after this one, fetched with the same params and the next `page` (a page list) or the cursor (a time list), after D13's pacing.
   *
   * @throws WatchTower15Error when this is the last page: check `hasNextPage()` first
   */
  async getNextPage(): Promise<Page<T, M>> {
    const next = this.next();
    if (next === null) {
      throw new WatchTower15Error('There is no next page: check `hasNextPage()` before calling `getNextPage()`.');
    }
    await this.pace();
    return this.fetchNext(next);
  }

  /** Every item of this page and of all the pages after it, lazily: the next page is requested only when the current one is used up. */
  async *[Symbol.asyncIterator](): AsyncGenerator<T, void, undefined> {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- the walk moves from page to page
    let page: Page<T, M> = this;
    for (;;) {
      yield* page.data;
      if (!page.hasNextPage()) return;
      page = await page.getNextPage();
    }
  }

  /** What asks for the next page: its cursor on a time list, its number on a page list; null on the last page. */
  private next(): string | number | null {
    if (this.nextCursor !== null) return this.nextCursor;
    if (this.currentPage !== null && this.lastPage !== null && this.currentPage < this.lastPage) return this.currentPage + 1;
    return null;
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
