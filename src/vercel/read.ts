import type * as AI from 'ai';

import type { MessageDelivery } from '../core/format.js';
import { eventOf, readDelta } from '../core/format-read.js';
import type { VercelEvent } from './codec/events.js';

/**
 * Read one delivery of a Vercel adapter's message as the chunk it carries:
 * the inverse of the adapter's write. A `text-delta` or `reasoning-delta`
 * carries the text the delivery appended to its message's `delta`, and a
 * `tool-input-delta` the text appended to its `inputTextDelta`. Every other
 * event is the message's `data` as it is, a `user-message` included.
 * @template TMetadata - Per-message metadata type.
 * @template TDataParts - Custom data-part types.
 * @template TTools - Tool set typing a user message's tool parts.
 * @param delivery - The message as it now stands and the operations that brought it there.
 * @returns The event, or `undefined` for a delivery that appended no text to a delta's message.
 * @throws {Ably.ErrorInfo} `MessageDecodeFailed` when the message's `data` is not an object with a `type`.
 */
export const readChunk = <
  TMetadata = unknown,
  TDataParts extends AI.UIDataTypes = AI.UIDataTypes,
  TTools extends AI.UITools = AI.UITools,
>(
  delivery: MessageDelivery,
): VercelEvent<TMetadata, TDataParts, TTools> | undefined => {
  const chunk = eventOf<VercelEvent<TMetadata, TDataParts, TTools>>(delivery.message);
  switch (chunk.type) {
    case 'text-delta':
    case 'reasoning-delta': {
      return readDelta(delivery, '/delta', chunk, (delta) => ({ ...chunk, delta }));
    }
    case 'tool-input-delta': {
      return readDelta(delivery, '/inputTextDelta', chunk, (inputTextDelta) => ({ ...chunk, inputTextDelta }));
    }
    default: {
      return chunk;
    }
  }
};
