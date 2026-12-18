/**
 * Chunk reader: turns what a channel delivers into the chunks `useChat`
 * reads.
 *
 * `useChat` reads deltas, and a stream of deltas reaches a subscriber as one
 * message that patches grow, so the reader follows each stream through the
 * event reader (`src/core/client/event-reader.ts`) with the Vercel format's
 * read (`../read.ts`). What is `useChat`'s own is here: a `user-message` is
 * not a chunk it reads.
 */

import type * as Ably from '@ably/pubsub-core';
import type * as AI from 'ai';

import { createEventReader, type EventReader } from '../../core/client/event-reader.js';
import type { Logger } from '../../logger.js';
import { VERCEL_MESSAGE_NAME, type VercelEvent } from '../codec/events.js';
import { readChunk } from '../read.js';

/** Reads one channel's messages into chunks, for live delivery and history together. */
export class ChunkReader {
  private readonly _events: EventReader<VercelEvent>;

  /**
   * @param logger - The chat transport's logger.
   */
  constructor(logger: Logger) {
    this._events = createEventReader<VercelEvent>({ name: VERCEL_MESSAGE_NAME, read: readChunk }, { logger });
  }

  /**
   * Read one message the channel delivered, live or from history.
   * @param message - The message.
   * @returns The chunk it carries for `useChat`, or `undefined` when it carries none: a message the Vercel adapter did not publish, a `user-message`, a delivery already read, one that adds no text, or a delete.
   * @throws {Ably.ErrorInfo} `MessageDecodeFailed` when a message of the adapter's is not an object with a `type`, or a patch does not apply to the message it patches.
   */
  read(message: Ably.InboundMessage): AI.UIMessageChunk | undefined {
    const event = this._events.read(message)?.event;
    // Read as a string so the comparison does not narrow the event: the
    // narrowed union is the SDK's own only on the releases that have every
    // chunk type, and the cast below must hold on all of them.
    const type: string | undefined = event?.type;
    if (type === 'user-message') return undefined;
    // CAST: with the `user-message` passed over, the events the format reads
    // are chunks, and `useChat`'s reducer passes over a type it does not know.
    return event as AI.UIMessageChunk | undefined;
  }
}
