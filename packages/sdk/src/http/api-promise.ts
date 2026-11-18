import type { ResponseInfo } from './response-info.js';

/** What one call produced: the decoded data, the answer's facts and the raw `Response`. */
export interface ApiResult<T> {
  readonly data: T;
  readonly response: ResponseInfo;
  readonly raw: Response;
}

/** What `.withResponse()` resolves to (D14). */
export interface WithResponse<T> {
  readonly data: T;
  readonly response: ResponseInfo;
}

/**
 * Every call returns one: `await` it for the data, `.withResponse()` for the data and the answer's facts, `.asResponse()` for the raw `Response`,
 * unread and unmapped (D14). Rows 3.4 and 4.1 fill the bodies.
 */
export class APIPromise<T> implements PromiseLike<T> {
  private readonly run: () => Promise<ApiResult<T>>;

  constructor(run: () => Promise<ApiResult<T>>) {
    this.run = run;
  }

  then<R1 = T, R2 = never>(
    onfulfilled?: ((value: T) => PromiseLike<R1> | R1) | null,
    onrejected?: ((reason: unknown) => PromiseLike<R2> | R2) | null,
  ): Promise<R1 | R2> {
    void this.run;
    void onfulfilled;
    void onrejected;
    throw new Error('not implemented');
  }

  catch<R = never>(onrejected?: ((reason: unknown) => PromiseLike<R> | R) | null): Promise<R | T> {
    void onrejected;
    throw new Error('not implemented');
  }

  finally(onfinally?: (() => void) | null): Promise<T> {
    void onfinally;
    throw new Error('not implemented');
  }

  withResponse(): Promise<WithResponse<T>> {
    throw new Error('not implemented');
  }

  asResponse(): Promise<Response> {
    throw new Error('not implemented');
  }
}
