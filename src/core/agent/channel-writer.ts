/**
 * The channel an agent adapter writes to: the Pub/Sub operations it calls,
 * and nothing else.
 */

import type * as Ably from '@ably/pubsub-core';

/**
 * The channel operations an adapter needs. An `Ably.RealtimeChannel` satisfies
 * it directly, and so does a channel handle from the server SDK's channel
 * pool; tests supply a fake.
 */
export interface ChannelWriter {
  /**
   * Publish a new message.
   * @param message - The message to publish.
   * @returns The ack, whose first serial names the new message.
   */
  publish(message: Ably.Message): Promise<Ably.PublishResult>;
  /**
   * Publish a message and return the Pub/Sub message stream that writes to
   * it. An adapter opens one for each stream of deltas, with the first delta
   * as the message.
   * @param message - The message to publish. The stream starts from its `name`, `data` and `extras`.
   * @returns The stream, once the message is published.
   */
  newMessageStream(message: Ably.Message): Promise<Ably.MessageStream>;
  /**
   * Return a message stream that carries on writing to an existing message.
   * Only an adapter that carries on another adapter's open streams calls it.
   * @param message - The latest version of the message, as `getMessage` read it.
   * @returns The stream, or a promise of it, as the server SDK's channel pool returns.
   */
  adoptMessageStream(message: Ably.Message): Ably.MessageStream | Promise<Ably.MessageStream>;
  /**
   * Read the latest version of the message named by `serial`, with its whole
   * content. Only an adapter that carries on another adapter's open streams
   * needs it, so it is optional: a channel without it serves every other write.
   * @param serial - The serial of the message to read.
   * @returns The message.
   */
  getMessage?(serial: string): Promise<Ably.Message>;
}
