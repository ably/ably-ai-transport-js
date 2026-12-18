/**
 * The event format: one account of a set of events, in both directions. Its
 * `write` says which write each event needs, and an agent adapter is built on
 * it. Its `read` says which event a delivery of one of its messages carries,
 * and an event reader is built on it. Both speak in Pub/Sub patch operations
 * on a message's `data`, so `read` undoes what `write` did.
 *
 * It sits beside the adapter and the client code so that neither imports the
 * other for it.
 */

import type * as Ably from '@ably/pubsub-core';

import type { WriteEvent } from './adapter/message-streams.js';

/** One delivery of a message, as a format's `read` sees it. */
export interface MessageDelivery {
  /**
   * The message as it now stands, with this delivery applied to the copy the
   * reader held: its `data` with all of a stream's text so far, and its
   * headers.
   */
  message: Ably.InboundMessage;
  /**
   * Operations on `data` that take the copy the reader held to `message`.
   * The first delivery of a message carries one `set` with no path, whose
   * `data` is the whole of the message's `data`. A `message.patch` carries
   * its own operations, as the channel delivered them. A whole
   * `message.update` to a message the reader holds carries operations the
   * reader derived by comparing the two, which are not the ones the agent
   * sent: a string that grew is an `append` of the added text, however the
   * agent wrote it. A `set` carries its value as a value, never as JSON
   * text.
   */
  operations: Ably.MessagePatchDataOperation[];
}

/**
 * A format's code for one delivery: the inverse of its {@link WriteEvent}.
 * It returns the same events however the channel delivered a message when it
 * follows two rules. It takes a delta's text as every `append` at the delta's
 * path, joined in order, since a patch can hold several. It takes every other
 * field from `message.data`, never from an operation, since a field's change
 * can arrive as a `set` or as an `append`. A path it takes as a delta must
 * only ever be appended to by the format's `write`.
 * @template E - The format's event union.
 * @param delivery - The message as it now stands and the operations that brought it there.
 * @returns The event, or `undefined` for a delivery that carries none for the application.
 */
export type ReadEvent<E> = (delivery: MessageDelivery) => E | undefined;

/**
 * An application's own event format: the name its messages go under, the code
 * that says which write each event needs, and the code that says which event
 * each delivery carries. It is what each provider's adapter in this package is
 * written as.
 * @template E - The event union.
 */
export interface EventFormat<E> {
  /**
   * The name of every message the adapter publishes, by which a subscriber
   * tells them from the channel's other messages.
   */
  name: string;
  /**
   * The code for one event, called with the writes to make it on: typically a
   * `switch` over the event's `type` whose every case makes one call and
   * returns it without awaiting it, and whose `default` returns `undefined`.
   * `publish` puts an event on the channel whole, `patch` adds a delta to its
   * stream's message, which the stream's first delta opens, and `skip` keeps
   * an event off the channel. A start event names the stream it starts and an
   * end event the stream it ends, through `publish`'s options. Returning
   * `undefined`, with nothing written, refuses an event of a type the format
   * has no case for: `send` and a pipe reject with `InvalidArgument`, and a
   * writer's `write` throws it.
   */
  write: WriteEvent<E>;
  /**
   * The code for one delivery of the format's messages, called with the
   * message as it now stands and the operations that brought it there. Only
   * an event reader calls it, so a format that is only written needs none.
   * See {@link ReadEvent}.
   */
  read?: ReadEvent<E>;
}
