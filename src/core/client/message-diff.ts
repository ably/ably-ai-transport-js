/**
 * Message difference: the patch operations that take one whole delivery of a
 * message's `data` to a later one.
 *
 * A `message.update` carries a message whole and names no operations, so the
 * event reader derives some: applying them to the data it holds, as the
 * Pub/Sub SDK applies a patch, gives the data delivered. They are not the
 * operations the publisher sent. A string the delivered string extends is an
 * `append` of the added text whether the publisher appended to it or set it,
 * since two whole messages cannot tell those apart.
 */

import type * as Ably from '@ably/pubsub-core';

import { isRecord } from '../../utils.js';

/**
 * A path's last token for an object key, escaped as RFC 6901 has it.
 * @param key - The key.
 * @returns The token.
 */
const token = (key: string): string => key.replaceAll('~', '~0').replaceAll('/', '~1');

/**
 * Collect the operations that take one value to another.
 * @param held - The value held.
 * @param delivered - The value delivered.
 * @param path - The JSON Pointer path of the two values, empty for the whole of `data`.
 * @param operations - Receives the operations, in the order the delivered value is walked.
 */
const collect = (
  held: unknown,
  delivered: unknown,
  path: string,
  operations: Ably.MessagePatchDataOperation[],
): void => {
  // An operation on the whole of `data` carries no path.
  const at = path === '' ? {} : { path };
  if (typeof held === 'string' && typeof delivered === 'string') {
    if (held === delivered) return;
    operations.push(
      delivered.startsWith(held)
        ? { op: 'append', ...at, data: delivered.slice(held.length) }
        : { op: 'set', ...at, data: delivered },
    );
    return;
  }
  if (Array.isArray(held) && Array.isArray(delivered) && held.length === delivered.length) {
    // CAST: `Array.isArray` narrows to `any[]`; the items are read as unknown.
    const heldItems = held as unknown[];
    // CAST: as above.
    const deliveredItems = delivered as unknown[];
    for (const [index, item] of heldItems.entries()) {
      collect(item, deliveredItems[index], `${path}/${String(index)}`, operations);
    }
    return;
  }
  if (isRecord(held) && isRecord(delivered) && !Array.isArray(held) && !Array.isArray(delivered)) {
    for (const key of Object.keys(held)) {
      const keyPath = `${path}/${token(key)}`;
      if (key in delivered) collect(held[key], delivered[key], keyPath, operations);
      else operations.push({ op: 'remove', path: keyPath });
    }
    for (const key of Object.keys(delivered)) {
      if (!(key in held)) operations.push({ op: 'set', path: `${path}/${token(key)}`, data: delivered[key] });
    }
    return;
  }
  if (held !== delivered) operations.push({ op: 'set', ...at, data: delivered });
};

/**
 * Derive the patch operations that take the `data` of a message as held to
 * its `data` as delivered whole.
 *
 * An object is compared key by key: a key the delivered object lacks is a
 * `remove`, a key it adds is a `set`, and a key in both is compared in turn.
 * A string the delivered string extends is an `append` of the added text, and
 * any other changed string a `set`. Arrays of the same length are compared
 * element by element, and an array whose length changed is one `set` of the
 * whole array. Any other value that differs is a `set`. An operation on the
 * whole of `data` carries no path.
 * @param held - The message's `data` as held.
 * @param delivered - The message's `data` as delivered.
 * @returns The operations, none when the two are equal. A `set` carries its value as it is, not as JSON text.
 */
export const diffMessage = (held: unknown, delivered: unknown): Ably.MessagePatchDataOperation[] => {
  const operations: Ably.MessagePatchDataOperation[] = [];
  collect(held, delivered, '', operations);
  return operations;
};
