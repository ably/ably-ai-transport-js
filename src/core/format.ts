/**
 * The event format: one account of a set of events, in both directions. Its
 * `write` says which write each event needs, and an agent adapter is built on
 * it. Its `read` says which event a delivery of one of its messages carries,
 * and an event reader is built on it. Both speak in Pub/Sub patch operations
 * on a message's `data`, so `read` undoes what `write` did.
 *
 * This module holds everything a format is written against: the writes its
 * `write` makes and the delivery its `read` is given. It sits beside the
 * adapter and the client code and imports neither, so that neither imports
 * the other for it.
 */

import type * as Ably from '@ably/pubsub-core';

/** How {@link MessageWriter.publish} publishes an event's message. */
export interface PublishOptions {
  /** The key of the stream the event opens. */
  starts?: string;
  /** The key of the stream the event ends. */
  ends?: string;
  /** Deliver the event to subscribers and do not store it. */
  ephemeral?: boolean;
}

/**
 * The writes a format's code makes for an event: `publish` for one that
 * travels whole, `patch` for a delta of a stream, and `skip` for one kept off
 * the channel. Each is made once the writes called before it are made, so the
 * code returns the write without awaiting it. An event writer and a pipe make
 * them on message streams of their own; an adapter's `send`, which holds no
 * stream, refuses `patch`.
 */
export interface MessageWriter {
  /**
   * Publish an event whole, as a message of its own.
   * @param data - The event, as the message's data.
   * @param options - How the message is published.
   * @returns The ack serial of the publish.
   * @throws {Ably.ErrorInfo} The error that stops the writer: the channel's error, as thrown, when it refuses the publish; `StreamedMessageFinalizeFailed` when the stream the event starts afresh or ends could not be repaired; `InternalError` when the ack carries no serial. `OperationCancelled` once aborted, and `StreamClosed` once closed.
   */
  publish(data: unknown, options?: PublishOptions): Promise<string>;
  /**
   * Write a delta to its stream. The stream's first delta is published whole
   * and opens the stream's message, through a Pub/Sub message stream. A later
   * one is sent as a patch to that message, with the operations as they are.
   * @param key - The format's key for the stream, unique among the streams open at once.
   * @param data - The delta, which is the message's data when it opens the stream. It already holds what the operations produce: the text they append and the values they set.
   * @param operations - The Pub/Sub patch operations that bring the stream's message up to the delta: an `append` of its text, and a `set` or a `remove` for any other field it changes.
   * @returns The serial of the stream's message.
   * @throws {Ably.ErrorInfo} The error that stops the writer: the channel's error, as thrown, when it refuses the write or the read of an adopted message. `OperationCancelled` once aborted, and `StreamClosed` once closed. `InvalidArgument` from `send`, which holds no stream.
   */
  patch(key: string, data: unknown, operations: Ably.MessagePatchDataOperation[]): Promise<string>;
  /**
   * Keep an event off the channel: write nothing for it.
   * @param type - The event's type, for the log.
   * @returns Nothing, as the event lands on no message.
   * @throws {Ably.ErrorInfo} The error that stopped the writer. `OperationCancelled` once aborted, and `StreamClosed` once closed.
   */
  skip(type: string): Promise<undefined>;
}

/**
 * A format's code for one event: its `switch` over the event's `type`, which
 * makes the event's one write and returns its promise without awaiting it, so
 * writes are made in the order of the calls. It returns `undefined`, with
 * nothing written, for a type it has no case for, which each caller then
 * reports its own way: `send` and a pipe reject, a writer's `write` throws,
 * and a relay adapter has the relay skip the event.
 * @template E - The adapter's event union.
 * @param out - The writes to make the event's write on.
 * @param event - The event.
 * @returns The write, not awaited, or `undefined` for a type the code has no case for.
 */
export type WriteEvent<E> = (out: MessageWriter, event: E) => Promise<string | undefined> | undefined;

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
