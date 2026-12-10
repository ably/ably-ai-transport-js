import * as Ably from '@ably/pubsub-core';

import { ErrorCode } from './errors.js';

const RESPONSE_EXCERPT_CHARS = 200;

/**
 * Extract a human-readable message from an unknown thrown value.
 * @param error - The thrown value.
 * @returns The error's `message` when it is an `Error`, otherwise its string form.
 */
export const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Narrow an unknown thrown value to an `Ably.ErrorInfo` for use as a wrapping
 * `cause`, returning `undefined` when it is not one. Pass the result as the
 * fourth argument to the `Ably.ErrorInfo` constructor to preserve the error
 * chain without asserting a type the value may not have.
 * @param error - The thrown value.
 * @returns The value when it is an `Ably.ErrorInfo`, otherwise `undefined`.
 */
export const errorCause = (error: unknown): Ably.ErrorInfo | undefined =>
  error instanceof Ably.ErrorInfo ? error : undefined;

/**
 * Wrap a failure to read a channel, such as an attach the channel refused
 * or a history page that could not be fetched. The wrapped error keeps the
 * failure's code and status, `InternalError` when it has no code, and
 * carries the failure as its cause. ably-js rejects some reads with a
 * `PartialErrorInfo`, such as a history request that timed out, and an
 * `ErrorInfo` takes only an `ErrorInfo` as its cause, so such a failure is
 * carried as one.
 * @param error - The failure.
 * @returns The error to report.
 */
export const wrapReadError = (error: unknown): Ably.ErrorInfo => {
  const cause =
    error instanceof Ably.PartialErrorInfo
      ? new Ably.ErrorInfo(
          error.message,
          error.code ?? ErrorCode.InternalError,
          error.statusCode ?? 500,
          errorCause(error.cause),
        )
      : errorCause(error);
  return new Ably.ErrorInfo(
    `unable to read the channel; ${errorMessage(error)}`,
    cause?.code ?? ErrorCode.InternalError,
    cause?.statusCode ?? 500,
    cause,
  );
};

/**
 * What a failed response says about itself: the start of its body, or its
 * status text when the body is empty or cannot be read.
 * @param response - The response.
 * @returns The text.
 */
export const responseText = async (response: Response): Promise<string> => {
  let text: string;
  try {
    text = await response.text();
  } catch {
    return response.statusText;
  }
  if (text === '') return response.statusText;
  return text.length > RESPONSE_EXCERPT_CHARS ? `${text.slice(0, RESPONSE_EXCERPT_CHARS)}…` : text;
};

/**
 * Wait for a promise to settle, whichever way it settles. Its failure is not
 * dropped by this call: the promise still rejects for whoever awaits it
 * directly, and this gives a caller that only needs the ordering, or that
 * will never await it, a promise that cannot reject.
 * @param promise - The promise to wait for.
 * @returns Resolves once it has resolved or rejected.
 */
export const settled = async (promise: Promise<unknown>): Promise<void> => {
  await Promise.allSettled([promise]);
};

/**
 * An object type with each property that admits `undefined` made optional and
 * its `undefined` removed. A property typed `unknown` stays required: it
 * admits `undefined` by being broad, not by being optional.
 */
export type Stripped<T> = {
  [K in keyof T as undefined extends T[K] ? (unknown extends T[K] ? K : never) : K]: T[K];
} & {
  [K in keyof T as undefined extends T[K] ? (unknown extends T[K] ? never : K) : never]?: Exclude<T[K], undefined>;
};

/**
 * Copy an object without the keys whose value is `undefined`, so an event
 * built from optional fields carries only the fields that are set.
 * @param obj - The object to copy. It is not changed.
 * @returns A shallow copy without the undefined-valued keys.
 */
export const stripUndefined = <T extends Record<string, unknown>>(obj: T): Stripped<T> =>
  // CAST: the filter leaves every key whose value is defined, which is what
  // Stripped<T> says of the object: required keys present, optional keys absent when undefined.
  Object.fromEntries(Object.entries(obj).filter(([, value]) => value !== undefined)) as Stripped<T>;
