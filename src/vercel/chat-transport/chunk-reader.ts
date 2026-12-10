/**
 * Chunk reader: turns what a channel delivers into the chunks `useChat`
 * reads.
 *
 * `useChat` reads deltas, and a stream of deltas reaches a subscriber as one
 * message that patches grow, so the reader follows each stream through the
 * event reader the client adapters share (`src/core/client/event-reader.ts`),
 * telling it which chunks stream and which end a stream. What is the Vercel adapter's own is here: a message of the
 * adapter's must hold a chunk, and a `user-message` is not one `useChat`
 * reads.
 */

import * as Ably from '@ably/pubsub-core';
import type * as AI from 'ai';

import { type DeltaStream, EventReader } from '../../core/client/event-reader.js';
import { ErrorCode } from '../../errors.js';
import type { Logger } from '../../logger.js';
import { isRecord } from '../../utils.js';
import { VERCEL_MESSAGE_NAME, type VercelEvent } from '../codec/events.js';

/**
 * The stream a delta chunk belongs to: text and reasoning under the part's
 * id, tool input under the tool call's id.
 * @param chunk - A chunk read off the channel.
 * @returns The stream and the field of its text, or `undefined` for a chunk that is no delta.
 */
const streamOf = (chunk: VercelEvent): DeltaStream | undefined => {
  switch (chunk.type) {
    case 'text-delta':
    case 'reasoning-delta': {
      return { key: chunk.id, field: 'delta' };
    }
    case 'tool-input-delta': {
      return { key: chunk.toolCallId, field: 'inputTextDelta' };
    }
    default: {
      return undefined;
    }
  }
};

/**
 * The stream a chunk ends.
 * @param chunk - A chunk read off the channel.
 * @returns The stream's key, or `undefined` for a chunk that ends none.
 */
const endOf = (chunk: VercelEvent): string | undefined => {
  switch (chunk.type) {
    case 'text-end':
    case 'reasoning-end': {
      return chunk.id;
    }
    case 'tool-input-available':
    case 'tool-input-error': {
      return chunk.toolCallId;
    }
    default: {
      return undefined;
    }
  }
};

/** Reads one channel's messages into chunks, for live delivery and history together. */
export class ChunkReader {
  private readonly _events: EventReader<VercelEvent>;

  /**
   * @param logger - The chat transport's logger.
   */
  constructor(logger: Logger) {
    this._events = new EventReader({ messageName: VERCEL_MESSAGE_NAME, streamOf, endOf, logger });
  }

  /**
   * Read one message the channel delivered, live or from history.
   * @param message - The message.
   * @returns The chunk it carries for `useChat`, or `undefined` when it carries none: a message the Vercel adapter did not publish, a `user-message`, a delivery already read, one that adds no text, or a delete.
   * @throws {Ably.ErrorInfo} `MessageDecodeFailed` when a message of the adapter's is not a chunk, or patches a stream in a way the adapter does not write.
   */
  read(message: Ably.InboundMessage): AI.UIMessageChunk | undefined {
    if (message.name !== VERCEL_MESSAGE_NAME) return undefined;
    if (message.action === 'message.create' || message.action === 'message.update') {
      const data: unknown = message.data;
      if (!isRecord(data) || typeof data.type !== 'string') {
        throw new Ably.ErrorInfo('unable to read message; its data is not a chunk', ErrorCode.MessageDecodeFailed, 500);
      }
      if (data.type === 'user-message') return undefined;
    }
    // CAST: the events the reader hands on are chunks: the `user-message` is
    // passed over above, and `useChat`'s reducer passes over a type it does
    // not know.
    return this._events.read(message) as AI.UIMessageChunk | undefined;
  }
}
