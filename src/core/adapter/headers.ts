/**
 * The headers a `send` or `pipe` call, or an event writer, attaches to every
 * message it publishes, over the defaults an agent adapter was created with.
 *
 * They ride under `extras.headers`, the key Ably provides for a publisher's
 * own fields.
 * Ably admits only a flat map of string, number, boolean and null values under
 * that key, so the type admits the same, and `prepareHeaders` checks it once
 * per call, before anything is published, for a caller outside TypeScript or
 * behind a cast.
 */

import * as Ably from '@ably/pubsub-core';

import { ErrorCode } from '../../errors.js';

/** A value Ably admits under `extras.headers` as it is. */
export type HeaderPrimitive = string | number | boolean | null;

const isHeaderPrimitive = (value: unknown): value is HeaderPrimitive =>
  value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';

/**
 * The headers a `send` or `pipe` call, or an event writer, attaches to every
 * message it publishes:
 * a flat map of the values Ably stores under `extras.headers`.
 */
export type MessageHeaders = Record<string, HeaderPrimitive>;

/**
 * Check a call's headers before anything is published. An `undefined` value is
 * dropped; any other value
 * outside string, number, boolean and null is rejected.
 * @param headers - The call's headers, or `undefined` for none.
 * @param operation - The call, for the error message.
 * @returns The headers to publish, or `undefined` when there are none.
 * @throws {Ably.ErrorInfo} `InvalidArgument` naming the first key whose value Ably would not store.
 */
export const prepareHeaders = (
  headers: Record<string, unknown> | undefined,
  operation: 'send' | 'pipe' | 'create writer' | 'adopt writer' | 'create agent adapter' | 'create relay adapter',
): MessageHeaders | undefined => {
  if (headers === undefined) return undefined;
  const prepared: MessageHeaders = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    if (!isHeaderPrimitive(value)) {
      throw new Ably.ErrorInfo(
        `unable to ${operation}; header '${key}' is not a string, number, boolean or null`,
        ErrorCode.InvalidArgument,
        400,
      );
    }
    prepared[key] = value;
  }
  return Object.keys(prepared).length === 0 ? undefined : prepared;
};

/**
 * The call's headers over an adapter's defaults, the call's winning where both
 * name a key.
 * @param defaults - The adapter's checked defaults, or `undefined` for none.
 * @param call - The call's checked headers, or `undefined` for none.
 * @returns The merged headers, or `undefined` when neither has any.
 */
export const mergeHeaders = (
  defaults: MessageHeaders | undefined,
  call: MessageHeaders | undefined,
): MessageHeaders | undefined => {
  if (defaults === undefined) return call;
  if (call === undefined) return defaults;
  return { ...defaults, ...call };
};
