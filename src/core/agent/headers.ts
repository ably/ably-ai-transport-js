import * as Ably from '@ably/pubsub-core';

import { ErrorCode } from '../../errors.js';

/** A value Ably admits under `extras.headers` as it is. */
export type HeaderPrimitive = string | number | boolean | null;

const isHeaderPrimitive = (value: unknown): value is HeaderPrimitive =>
  value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';

/**
 * The headers an agent adapter attaches to every message it publishes: a flat
 * map of the values Ably stores under `extras.headers`.
 */
export type MessageHeaders = Record<string, HeaderPrimitive>;

/**
 * Check an adapter's headers before anything is published. An `undefined`
 * value is dropped; any other value outside string, number, boolean and null
 * is rejected.
 * @param headers - The adapter's headers, or `undefined` for none.
 * @returns The headers to publish, or `undefined` when there are none.
 * @throws {Ably.ErrorInfo} `InvalidArgument` naming the first key whose value Ably would not store.
 */
export const prepareHeaders = (headers: Record<string, unknown> | undefined): MessageHeaders | undefined => {
  if (headers === undefined) return undefined;
  const prepared: MessageHeaders = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    if (!isHeaderPrimitive(value)) {
      throw new Ably.ErrorInfo(
        `unable to create agent adapter; header '${key}' is not a string, number, boolean or null`,
        ErrorCode.InvalidArgument,
        400,
      );
    }
    prepared[key] = value;
  }
  return Object.keys(prepared).length === 0 ? undefined : prepared;
};
