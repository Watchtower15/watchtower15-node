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
 * Every call returns one: `await` it for the data, `.withResponse()` for the data and the answer's facts, `.asResponse()` for the raw `Response`, unread
 * (D14). The request is made when the promise is first consumed (`then`, `catch`, `finally`, `withResponse` or `asResponse`) and once: a call nobody awaits
 * sends nothing and leaves no unhandled rejection behind, and every consumer of one promise shares one answer. A non-2xx answer throws its `APIError`
 * (which carries the same `ResponseInfo` as `response`) whichever way the promise is consumed.
 */
export class APIPromise<T> implements PromiseLike<T> {
  private readonly run: () => Promise<ApiResult<T>>;
  private started: Promise<ApiResult<T>> | undefined;

  constructor(run: () => Promise<ApiResult<T>>) {
    this.run = run;
  }

  private result(): Promise<ApiResult<T>> {
    this.started ??= this.run();
    return this.started;
  }

  then<R1 = T, R2 = never>(
    onfulfilled?: ((value: T) => PromiseLike<R1> | R1) | null,
    onrejected?: ((reason: unknown) => PromiseLike<R2> | R2) | null,
  ): Promise<R1 | R2> {
    return this.result()
      .then((result) => result.data)
      .then(onfulfilled, onrejected);
  }

  catch<R = never>(onrejected?: ((reason: unknown) => PromiseLike<R> | R) | null): Promise<R | T> {
    return this.then(undefined, onrejected);
  }

  finally(onfinally?: (() => void) | null): Promise<T> {
    return this.then(
      (value) => {
        onfinally?.();
        return value;
      },
      (reason: unknown) => {
        onfinally?.();
        throw reason;
      },
    );
  }

  /** The data and the answer's facts: status, headers, request id, whether it was a replay, the rate limit. */
  async withResponse(): Promise<WithResponse<T>> {
    const { data, response } = await this.result();
    return { data, response };
  }

  /** The raw `Response` of the answer, its body unread; an error answer still throws. */
  async asResponse(): Promise<Response> {
    return (await this.result()).raw;
  }
}
