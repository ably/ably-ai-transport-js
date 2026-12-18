import type * as AI from 'ai';

import type { WriteEvent } from '../core/adapter/message-streams.js';
import type { MessageDelivery } from '../core/format.js';
import { writeChunk } from './adapter.js';
import { VERCEL_MESSAGE_NAME, type VercelEvent } from './codec/events.js';
import { readChunk } from './read.js';

/**
 * The Vercel adapter's event format: the name of its messages, the write
 * {@link vercelAdapter} makes for each chunk, and the read that turns each
 * delivery of one of its messages back into a chunk. Pass it to
 * `createEventReader` to read a channel the adapter writes, with the
 * application's `UIMessage` type parameters on `VercelEvent` when it has
 * them: `createEventReader<VercelEvent<MyMetadata, MyDataParts>>(vercelFormat)`.
 */
export const vercelFormat: {
  /** The name of every message the Vercel adapter publishes. */
  name: string;
  /** The write the adapter makes for one chunk. */
  write: WriteEvent<VercelEvent>;
  /**
   * The chunk one delivery carries, typed for the reader's `UIMessage` type parameters.
   * @param delivery - The message as it now stands and the operations that brought it there.
   * @returns The chunk, or `undefined` for a delivery that appended no text to a delta's message.
   */
  read: <
    TMetadata = unknown,
    TDataParts extends AI.UIDataTypes = AI.UIDataTypes,
    TTools extends AI.UITools = AI.UITools,
  >(
    delivery: MessageDelivery,
  ) => VercelEvent<TMetadata, TDataParts, TTools> | undefined;
} = {
  name: VERCEL_MESSAGE_NAME,
  write: writeChunk,
  read: readChunk,
};
