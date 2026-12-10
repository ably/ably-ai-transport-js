import type { Logger } from '../../logger.js';
import type { MessageHeaders } from './headers.js';

/**
 * What an adapter needs to carry on the streams another adapter left open, in
 * the same messages: the first adapter's {@link FlushResult.handoff}, given to
 * the next as {@link AgentAdapterOptions.handoff}. It is plain JSON, so a
 * caller can store it with a checkpoint and hand it on in another process.
 * Treat it as opaque.
 */
export interface WriterHandoff {
  /** The streams left open, in no particular order: the adapter's key for each, and the serial of its message. */
  streams: { key: string; serial: string }[];
}

/** Options for an agent adapter factory. */
export interface AgentAdapterOptions {
  /** Logger for the adapter's diagnostics: failed writes, streams that could not be repaired, cancelled pipes. Silent when omitted. */
  logger?: Logger;
  /**
   * Headers for every message the adapter publishes, under `extras.headers`,
   * the key Ably provides for a publisher's own fields: each event that
   * travels whole, and the message that a stream's first delta opens. A later
   * delta patches that message's `data` and leaves its headers as they are.
   * An `undefined` value is dropped; any other value outside string, number,
   * boolean and null is refused with `InvalidArgument` when the adapter is
   * created. A subscriber reads them off `message.extras.headers`.
   */
  headers?: MessageHeaders;
  /**
   * The streams another adapter left open, from its `flush` or `close`, for
   * this adapter to carry on in the same messages. It may have been stored
   * and read back as JSON. A later event of such a stream appends to the
   * message the other adapter opened, and its end event ends that message, so
   * each stream stays on one serial. The first write to such a stream reads
   * its message back with the channel's `getMessage` and adopts it with
   * `adoptMessageStream`, so its message stream carries on from the message's
   * content and sequence number; a failed read stops the adapter with the
   * channel's error. Hand a handoff on once the adapter it came from has
   * closed or been aborted. Otherwise both write to the same messages.
   * Without the handoff, an adapter given a stream's later events opens new
   * messages for them.
   */
  handoff?: WriterHandoff;
}

/**
 * The same type as {@link AgentAdapterOptions}.
 * @deprecated Use {@link AgentAdapterOptions}. Ably spells the term "adapter".
 */
export type AgentAdaptorOptions = AgentAdapterOptions;

/**
 * What `pipe` reads: a `ReadableStream` or any `AsyncIterable` of events. A
 * provider SDK stream that is async-iterable pipes in directly. The pipe pulls
 * one event at a time and releases the source when it ends, is cancelled or
 * errors: it releases a stream reader's lock, or calls an iterator's
 * `return()`. A `return()` that throws or rejects is logged at warn and is
 * never the pipe's outcome. Releasing a `ReadableStream` does not cancel it:
 * a pipe that stops early leaves the stream's producer, such as a model call,
 * running, and stopping it is the caller's job, for example by aborting the
 * model call with the same signal.
 * @template E - The adapter's event union.
 */
export type PipeSource<E> = ReadableStream<E> | AsyncIterable<E>;

/** Options for {@link AgentAdapter.pipe}. */
export interface PipeOptions {
  /** Fires to cancel the pipe. A read in progress is abandoned at once, and no event after it is written. The pipe then closes the adapter, which waits until what it wrote is on the channel and ends no open stream, and rejects with `OperationCancelled`, or `PipeFailed` when a stream could not be repaired. */
  signal?: AbortSignal;
}

/** What a pipe resolves with once its source has ended and everything it wrote is on the channel. */
export interface PipeResult {
  /**
   * The ack serial of the last publish the adapter made, including the
   * publish that opens a stream, or `undefined` when it published nothing. It
   * is the newest message the adapter created, so the latest point in channel
   * order it wrote: a client that rewinds to it misses nothing the adapter
   * published before it. It is not always the message the last event landed
   * on, which is an earlier one when that event appended to a stream opened
   * before the last publish; `write` resolves with that serial for each
   * event.
   */
  lastPublishSerial: string | undefined;
  /**
   * The same value as {@link PipeResult.lastPublishSerial}.
   * @deprecated Use {@link PipeResult.lastPublishSerial}. Everywhere else in
   * the SDK `serial` is the message an event landed on, which this is not.
   */
  serial: string | undefined;
}

/** What {@link AgentAdapter.flush} and {@link AgentAdapter.close} resolve with. */
export interface FlushResult {
  /**
   * The serial of the message the last event written landed on, as its
   * `write` resolved with: for a delta, the message the stream's first delta
   * opened. An event the adapter kept off the channel leaves it as it was,
   * and it is `undefined` until an event has landed.
   */
  serial: string | undefined;
  /**
   * The streams the adapter has open once everything written is on the
   * channel. An adapter created with it as {@link AgentAdapterOptions.handoff}
   * carries them on in the same messages, so each stream stays on one serial
   * and its end event ends that serial. Store it beside the progress you
   * record.
   */
  handoff: WriterHandoff;
}

/**
 * Writes one stream of a provider's events on a channel: one turn, one run,
 * one response. It keeps the table of the streams those events have open for
 * its life, so create one for each stream of events. Creating one publishes
 * nothing. Disposable, so leaving an `await using` block closes it as
 * {@link AgentAdapter.close} does. A failure that had already stopped the
 * adapter is not thrown again there: the call that met it rejected with it,
 * so that error leaves the block as it is, not inside a `SuppressedError`.
 * @template E - The adapter's event union.
 */
export interface AgentAdapter<E> extends AsyncDisposable {
  /**
   * Write one event. An event that travels whole is published as a message of
   * its own, and the promise resolves once the channel has acknowledged it. A
   * delta is written to its stream's message: the stream's first delta
   * publishes the message and resolves once it is acknowledged, and each
   * later one appends its text and resolves without waiting for the channel,
   * so nothing caps the appends in flight. {@link AgentAdapter.flush} waits
   * for them. An event that ends a stream, or that starts one afresh under a
   * key whose stream is still open, first closes the open stream's message,
   * which repairs it if an append failed, and is then published.
   *
   * Writes are made in the order they were called, whether or not the caller
   * awaits each one. Await the promise or handle its rejection, as with any
   * promise: once the adapter has stopped, every write called after the one
   * that stopped it rejects, and a rejection nothing handles is an unhandled
   * rejection.
   *
   * A stream whose end event has not been written stays open for the
   * adapter's life, so a later delta under the same stream key appends to its
   * message, until an event starts a new stream under that key. Providers
   * reuse ids across responses, so the stream that was open is taken to have
   * been cut off before its end event, such as by a model call that failed.
   * Its message is left as it is, with no end, and the new stream's deltas
   * open a message of their own.
   *
   * An event the adapter keeps off the channel is written as nothing, in its
   * turn. An event of a type the adapter does not know rejects, publishes
   * nothing, and leaves the adapter running. A failure to get a write onto
   * the channel stops the adapter: the writes called after it are not made,
   * and they, `flush` and `close` reject with the same error.
   * @param event - The event.
   * @returns The serial of the message the event landed on: a publish's ack serial, and for a delta the serial of its stream's message. `undefined` when the adapter keeps the event off the channel.
   * @throws {Ably.ErrorInfo} `InvalidArgument` for an event of a type the adapter does not know. Otherwise the error that stopped the adapter: the channel's own error, as thrown by the channel or by the message stream, when a publish or an append was refused; `StreamedMessageFinalizeFailed` when the stream an event starts afresh or ends could not be repaired; `InternalError` when a publish's ack had no serial, or when the channel threw a value that is not an `Ably.ErrorInfo`. `OperationCancelled` after `abort`, and `StreamClosed` after `close`.
   */
  write(event: E): Promise<string | undefined>;
  /**
   * Read a source of events, write each one as {@link AgentAdapter.write}
   * does, and close the adapter. The pipe reads the next event once the last
   * one is written. Resolves when the source ends, with the ack serial of
   * the last publish as `lastPublishSerial`. Before it settles either way the
   * pipe closes the adapter, so every message it wrote holds its full text
   * and the adapter takes no later write. A stream the source had not ended
   * gets no closing message, so a subscriber sees it stay open; the handoff
   * that carries it on comes from calling {@link AgentAdapter.close}, which
   * settles as the pipe's own close did.
   * @param source - The events to write, a ReadableStream or an async iterable.
   * @param options - The pipe's abort signal.
   * @returns The serial of the last publish, as `lastPublishSerial`; see {@link PipeResult}.
   * @throws {Ably.ErrorInfo} `OperationCancelled` when the signal fires; `PipeFailed` when the source throws, a write fails, or a stream cannot be repaired, with the failure as `cause`.
   */
  pipe(source: PipeSource<E>, options?: PipeOptions): Promise<PipeResult>;
  /**
   * Wait until everything written so far is on the channel, and keep the
   * adapter open. The writes called before it are made first; the adapter
   * then waits for the channel to acknowledge what it wrote and repairs a
   * stream whose append failed. Writes called after it are made once it
   * settles. Streams stay open, so a later delta carries on the same stream.
   * Once `flush` resolves, every event written before it is on the channel,
   * so a caller that records how far it has written records it then, with
   * the handoff that lets another adapter carry its open streams on. After
   * `close` has been called, settles as `close` does.
   * @returns The serial of the message the last event written landed on, and the handoff.
   * @throws {Ably.ErrorInfo} The error that stopped the adapter, if a write stopped it before this call or a stream could not be repaired (`StreamedMessageFinalizeFailed`, with the stream's error as `cause`). After `abort` is called, this is `OperationCancelled`, unless a failure stopped the adapter first.
   */
  flush(): Promise<FlushResult>;
  /**
   * Finish with the adapter. It does what {@link AgentAdapter.flush} does,
   * lets go of the message streams it holds, and rejects every later `write`.
   * It ends no stream: subscribers see a stream that was part-way through
   * stay open, and an adapter created with the handoff carries it on in the
   * same message, so a subscriber reads the same events, on the same serial,
   * as from one adapter. Await `close` before writing through an adapter
   * created with the handoff, or its writes can reach the channel ahead of
   * this adapter's. After a write has stopped the adapter, `close` still
   * settles the streams it holds and then rejects with the error that stopped
   * it. A second call settles as the first did, its failure included.
   * @returns As {@link AgentAdapter.flush}.
   * @throws {Ably.ErrorInfo} As {@link AgentAdapter.flush}.
   */
  close(): Promise<FlushResult>;
  /**
   * Stop the adapter immediately, without waiting for the channel. Writes
   * not yet made are dropped. The adapter does not wait for acks or repair a
   * failed write, so a write already sent may still land and a failed append
   * stays missing. Like {@link AgentAdapter.close}, it ends no stream.
   *
   * A pending or later `write`, `flush` or `close` rejects with
   * `OperationCancelled`, or with the failure that stopped the adapter first.
   * A `close` that had already settled keeps its outcome, so calling `close`
   * again still gives its handoff. Calling `abort` again does nothing, and
   * `await using` then closes nothing.
   */
  abort(): void;
}

/**
 * The same type as {@link AgentAdapter}.
 * @deprecated Use {@link AgentAdapter}. Ably spells the term "adapter".
 * @template E - The adapter's event union.
 */
export type AgentAdaptor<E> = AgentAdapter<E>;
