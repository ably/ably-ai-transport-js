/**
 * The agent adapter: the publish side of the SDK, over a channel the
 * application got from ably-js.
 *
 * An adapter knows one provider's events and one channel, and holds nothing else. A
 * stream of events is written through an event writer, which `newWriter`
 * gives out: it owns the table
 * of its open streams, from its first `write` to its `close`, over message streams of its own (`./message-streams.ts`). The adapter's
 * other three operations are shorthand: `pipeEach` and `pipe` for common uses
 * of a writer, and `send` for one whole message, which needs none.
 *
 * - `pipeEach(source)` writes each event the source yields through message streams of its own,
 *   hands it back, and closes them when the loop ends or leaves early.
 * - `pipe(source)` is `pipeEach` run to its end, resolving with the serial of
 *   the last publish as `lastPublishSerial`. Everywhere else, a `serial` the
 *   adapter returns is the message an event landed on.
 * - `send(event)` publishes one whole message, such as the user's prompt. It
 *   keeps no table of streams, so it refuses a
 *   delta, and reports a
 *   publish failure under its own codes.
 *
 * Every message carries the call's headers over the adapter's default
 * headers.
 *
 * On its first write the adapter reports which adapter and SDK release the
 * agent runs, through the channel's client's Ably-Agent string
 * (`./usage.ts`).
 *
 * The adapter holds no resource of its own, so it has no `close`. A pipe
 * flushes and repairs what it wrote on every exit: its source ending,
 * its signal, a failure, and for `pipeEach` the loop leaving early.
 */

import * as Ably from '@ably/pubsub-core';

import { ErrorCode } from '../../errors.js';
import { type Logger, LogLevel, makeLogger } from '../../logger.js';
import { errorCause, errorMessage, settled } from '../../utils.js';
import type { ChannelWriter } from './channel-writer.js';
import { mergeHeaders, type MessageHeaders, prepareHeaders } from './headers.js';
import { makeWrite, messageOf, MessageStreams, type MessageWriter, type WriteEvent } from './message-streams.js';
import { pipeEach as pipeEachDriver, pipeStream } from './pipe-stream.js';
import { usageReporter } from './usage.js';

/** Options for an agent adapter factory. */
export interface AgentAdapterOptions {
  /** Logger for the adapter's diagnostics: failed writes, streams that could not be repaired, cancelled pipes. Silent when omitted. */
  logger?: Logger;
  /**
   * Headers for every message the adapter publishes, under `extras.headers`.
   * A call's headers win over these where both name a key.
   * A call cannot remove a default: a call's key
   * with an `undefined` value is dropped, so the default stays, and a call
   * replaces it only with another value, `null` included. Checked as
   * {@link SendOptions.headers}, when the adapter is created.
   */
  headers?: MessageHeaders;
}

/**
 * The same type as {@link AgentAdapterOptions}.
 * @deprecated Use {@link AgentAdapterOptions}. Ably spells the term "adapter".
 */
export type AgentAdaptorOptions = AgentAdapterOptions;

/** The result of {@link AgentAdapter.send}. */
export interface SendResult {
  /** The ack serial of the message published for the event, or `undefined` when the adapter keeps the event off the channel. */
  serial: string | undefined;
}

/** Options for {@link AgentAdapter.send}. */
export interface SendOptions {
  /**
   * Headers for the message the call publishes, under `extras.headers`, the
   * key Ably provides for a publisher's own fields. They win over the
   * adapter's default headers where both name a key.
   * An `undefined` value is dropped; any other value outside
   * string, number, boolean and null rejects the call with `InvalidArgument`
   * before anything is published. A subscriber reads them off
   * `message.extras.headers`.
   */
  headers?: MessageHeaders;
}

/** Options for {@link AgentAdapter.pipe} and {@link AgentAdapter.pipeEach}. */
export interface PipeOptions {
  /** Fires to cancel the pipe. A read in progress is abandoned at once, and no event after it is written. Both pipes then flush and repair what they wrote, and set the message of a stream still open `aborted`; `pipe` rejects and `pipeEach` throws from the loop, with `OperationCancelled`, or `PipeFailed` when the repair failed. */
  signal?: AbortSignal;
  /**
   * Headers for every message the pipe publishes: each event that travels
   * whole, and the message that a stream's first delta opens. A later delta
   * patches that message's `data` and leaves its headers as they are. Merged
   * and checked as {@link SendOptions.headers}; a rejected pipe has not
   * touched its source.
   */
  headers?: MessageHeaders;
}

/** Options for {@link AgentAdapter.newWriter}. */
export interface WriterOptions {
  /**
   * Headers for every message the event writer publishes, as
   * {@link PipeOptions.headers} are for a pipe. Merged and checked as
   * {@link SendOptions.headers}, when the writer is created.
   */
  headers?: MessageHeaders;
}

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

/** What a pipe resolves with once its source has ended and everything it wrote is on the channel. */
export interface PipeResult {
  /**
   * The ack serial of the last publish the pipe made, including the publish
   * that opens a stream, or `undefined` when it published nothing. It is
   * the newest message the pipe created, so the latest point in channel order
   * it wrote: a client that rewinds to it misses nothing the pipe published
   * before it. It is not always the message the last event landed on, which
   * is an earlier one when that event appended to a stream opened
   * before the last publish; `pipeEach` hands that serial back for each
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

/**
 * One event, once the adapter has written it: what a `pipeEach` loop is
 * handed. Written means the adapter accepted the event and made the write it needs,
 * not that everything reached the channel or was
 * acknowledged: the event may have published a message, appended to
 * a stream's message, or, when the adapter keeps it off the channel,
 * made no write at all. A publish is handed back once acknowledged, an append
 * before its ack.
 * @template E - The adapter's event union.
 */
export interface WrittenEvent<E> {
  /** The event, as the caller or the source produced it. */
  event: E;
  /**
   * The serial of the message the event landed on: a publish's ack serial,
   * and for a delta, the serial of its stream's message. `undefined` when
   * the adapter keeps the event off the channel.
   */
  serial: string | undefined;
}

/**
 * The same type as {@link WrittenEvent}.
 * @deprecated Use {@link WrittenEvent}. An event is not always published: it
 * can append to a stream's message, or be kept off the channel.
 * @template E - The adapter's event union.
 */
export type Published<E> = WrittenEvent<E>;

/**
 * What a new writer needs to carry on the streams a writer left open, in the
 * same messages: the writer's {@link EventWriterResult.handoff}, given to the
 * adapter's `adoptWriter`. It is plain JSON, so a caller can store it with a
 * checkpoint and adopt it in another process. Treat it as opaque.
 */
export interface WriterHandoff {
  /** The streams left open, in no particular order: the adapter's key for each, and the serial of its message. */
  streams: { key: string; serial: string }[];
}

/** What {@link EventWriter.flush} and {@link EventWriter.close} resolve with. */
export interface EventWriterResult {
  /**
   * The serial of the message the last event written landed on, as a
   * `pipeEach` loop would have handed it back: for a delta, the message the
   * stream's first delta opened. An event the adapter kept off the channel
   * leaves it as it was, and it is `undefined` until an event has landed.
   */
  serial: string | undefined;
  /**
   * The streams the writer has open once everything written is on the
   * channel. A writer the adapter's `adoptWriter` opens from it carries them
   * on in the same messages, so each stream stays on one serial and its end
   * event ends that serial. Store it beside the progress you record.
   */
  handoff: WriterHandoff;
}

/**
 * Writes one caller's events on a channel, with
 * one table of open streams for its life. Disposable, so `await using` closes it as
 * {@link EventWriter.close} does.
 * @template E - The adapter's event union.
 */
export interface EventWriter<E> extends AsyncDisposable {
  /**
   * Hand over one event to be written. Returns without waiting for the
   * channel: the event's type is checked at the call, and its write is made
   * after those of the events handed over before it, in order.
   * Call {@link EventWriter.flush} to wait until it is on the channel and
   * learn the serial of the message it landed on. A failed append is repaired
   * before the event that ends its stream, or at the next `flush` or `close`.
   *
   * A stream whose end event has not been written stays open for the writer's
   * life, so a later delta under the same stream key appends to its message,
   * until an event starts a new stream under that key. Providers reuse ids
   * across responses, so the stream that was open is taken to have been cut
   * off before its end event, such as by a model call that failed. Its
   * message is set `aborted`, and the new stream's deltas open a message of
   * their own.
   *
   * An event of a type the adapter does not know throws at the call, publishes nothing,
   * and leaves the writer running. A failure to get a write onto the channel
   * stops the writer: the events handed over behind it are not written, nothing
   * more is published, and the next `write`, `flush` and `close` throw or
   * reject with it.
   * @param event - The event.
   * @throws {Ably.ErrorInfo} `InvalidArgument` for an event of a type the adapter does not know. After the writer stops, this is the error that stopped it: the channel's own error, as thrown by the channel or by the message stream, when a publish or an append was refused; `StreamedMessageFinalizeFailed` when the stream an event starts afresh or ends could not be repaired; or `InternalError` when a publish's ack had no serial, or when the channel threw a value that is not an `Ably.ErrorInfo`. After `close` or `abort` has been called, the error is `StreamClosed`.
   */
  write(event: E): void;
  /**
   * Wait until everything written so far is on the channel, and keep the
   * writer open. The events handed over before the call are written first;
   * the writer then waits for the channel to acknowledge what it wrote and
   * repairs a stream whose append failed. Events handed over after the call
   * are written once it settles. Streams stay open, so a later delta carries
   * on the same stream. Once `flush` resolves, every event handed over before
   * it is on the channel, so a caller that records how far it has written
   * records it then, with the handoff that lets a new writer carry its open
   * streams on. After `close` has been called, settles as `close` does.
   * @returns The serial of the message the last event written landed on, and the handoff.
   * @throws {Ably.ErrorInfo} The error that stopped the writer, if a write stopped it before this call or a stream could not be repaired (`StreamedMessageFinalizeFailed`, with the stream's error as `cause`). After `abort` is called, this is `OperationCancelled`, unless a failure stopped the writer first.
   */
  flush(): Promise<EventWriterResult>;
  /**
   * Stop the writer. It does what {@link EventWriter.flush} does, lets go of the message streams it holds, and then
   * refuses every later `write`. It ends no stream: a stream that was
   * part-way through stays `streaming` on the channel, and a writer the adapter's
   * `adoptWriter` opens from the handoff carries it on in the same message,
   * so a subscriber reads the same events, on the same serial, as from one
   * writer. Await `close` before writing through the new writer, or its writes
   * can reach the channel ahead of this one's. After a write has stopped the writer, `close` still settles the streams it holds
   * and then rejects with
   * the error that stopped it. A second call settles as
   * the first did, its failure included.
   * @returns As {@link EventWriter.flush}.
   * @throws {Ably.ErrorInfo} As {@link EventWriter.flush}.
   */
  close(): Promise<EventWriterResult>;
  /**
   * Stop the writer immediately, without waiting for the channel. Events not
   * yet written are dropped. The writer does not wait for acks or repair a
   * failed write, so a write already sent may still land and a failed append
   * stays missing. Like {@link EventWriter.close}, it ends no stream: each
   * stays `streaming` on the channel until a writer that adopts the last
   * handoff ends it, and for good when none does.
   *
   * A pending or later `flush` or `close` rejects with `OperationCancelled`,
   * or with the failure that stopped the writer first. A `close` that had already settled keeps its outcome, so calling `close` again still gives its handoff. A later `write` throws
   * `StreamClosed`. Calling it again does nothing.
   */
  abort(): void;
  /**
   * Close the writer as {@link EventWriter.close} does, for `await using`, so
   * the writer is closed however the block is left, and the error that
   * stopped it is thrown when the block exits. An error a `write`, `flush` or `close` inside the block already reported is not thrown again, so it leaves the block as it is, not inside a `SuppressedError`. After the writer was aborted,
   * it does nothing.
   * @throws {Ably.ErrorInfo} As {@link EventWriter.close}.
   */
  [Symbol.asyncDispose](): Promise<void>;
}

/**
 * Publishes one provider's events on one channel.
 * @template E - The adapter's event union.
 */
export interface AgentAdapter<E> {
  /**
   * Publish one event as a message of its own. Resolves with the ack serial
   * of the publish, or `undefined` when the adapter keeps the event off the
   * channel. Nothing is remembered for a later delta: `send` holds no stream.
   * @param event - The event to publish.
   * @param options - The call's headers.
   * @returns The ack serial of the publish, or `undefined` when the adapter published nothing.
   * @throws {Ably.ErrorInfo} `InvalidArgument` when a header value is not a string, number, boolean or null, when the event is of a type the adapter does not know, or when it is a delta of a stream, since `send` has no table of streams (nothing is published either way); `InsufficientCapability` when the channel rejects the publish for a capability reason; `WriteFailed` for any other publish failure; `InternalError` when the publish's ack carries no serial.
   */
  send(event: E, options?: SendOptions): Promise<SendResult>;
  /**
   * Read a source of events and write each one,
   * unattended. Resolves when the source ends, with the ack serial of the
   * last publish as `lastPublishSerial`. Before it settles either way the pipe flushes and repairs
   * what it wrote, so every message it wrote holds its full text. A stream
   * the source had not ended is given up: its message is set `aborted`, under
   * `extras.ai.streamState`, so a subscriber knows no more text is coming.
   * @param source - The events to write, a ReadableStream or an async iterable.
   * @param options - The pipe's abort signal and the call's headers.
   * @returns The serial of the last publish, as `lastPublishSerial`; see {@link PipeResult}.
   * @throws {Ably.ErrorInfo} `InvalidArgument` when a header value is not a string, number, boolean or null, before the source is touched; `OperationCancelled` when the signal fires; `PipeFailed` when the source throws, an event is of a type the adapter does not know, a write fails, or a stream cannot be repaired, with the failure as `cause`.
   */
  pipe(source: PipeSource<E>, options?: PipeOptions): Promise<PipeResult>;
  /**
   * Read a source of events, write each one, and hand
   * each back once it is written. Nothing is read or written until the loop
   * asks for the first event, and the next event is read only when the loop
   * body has finished with the last one.
   *
   * A publish is yielded once acked. An append to an open stream is yielded
   * at once, before its ack, so nothing caps the appends in flight: a source
   * faster than the connection queues them in ably-js. A failed append is
   * repaired before the event that ends its stream; a failed repair throws
   * from that event, which is never yielded. When the source ends, or the
   * pipe itself fails, the adapter flushes and repairs what it wrote before
   * the loop finishes or the failure is thrown.
   *
   * Leaving the loop early (`break`, `return`, a throw in the loop body) or
   * the signal firing stops reading, and the pipe then flushes and repairs
   * what it wrote before the loop exits, as `pipe` does on its signal. The
   * message of a stream still open is set `aborted`.
   * The signal throws `OperationCancelled`, or
   * `PipeFailed` when the repair fails. A repair that fails after a `break` or
   * a `return` throws `PipeFailed` from the loop's exit; after a throw in the
   * loop body, that throw is the error and the repair failure is logged.
   * Leaving early does not stop the source: a `ReadableStream` is released,
   * not cancelled, so its producer (a model call, say) keeps running until
   * the caller stops it, for example by aborting the model call with the
   * same signal. Track the last serial inside the loop if it is needed after
   * it.
   * @param source - The events to write, a ReadableStream or an async iterable.
   * @param options - The pipe's abort signal and the call's headers.
   * @returns The events, each with the serial of the message it landed on.
   * @throws {Ably.ErrorInfo} `InvalidArgument`, thrown by this call itself and not from the loop, when a header value is not a string, number, boolean or null; from the loop, `OperationCancelled` when the signal fires and `PipeFailed` when the source throws, an event is of a type the adapter does not know, a write fails, or a repair fails, with the failure as `cause`; `PipeFailed` from the loop's exit when the repair after a `break` or `return` fails.
   */
  pipeEach(source: PipeSource<E>, options?: PipeOptions): AsyncIterable<WrittenEvent<E>>;
  /**
   * Open an event writer: the way to write a stream of events when the
   * caller is handed them one at a time and owns no source to pipe. `write`
   * hands an event over and returns without waiting for the channel, as the
   * Pub/Sub message stream's `append` does; `pipe` and `pipeEach` are loops
   * over message streams of their own. The writer keeps one table of open streams for its life,
   * and nothing is published until the first `write`. Its `flush` waits until
   * what was written is on the channel, keeps the writer open and resolves
   * with the serial of the message the last event landed on; its `close`
   * does the same, then rejects later writes. It ends no open stream. Its
   * `abort` stops it immediately. It waits for nothing and ends no stream.
   * `await using` closes the writer too. An event of a type the adapter does not know
   * throws at its `write` and the writer carries on; a failure to get a write
   * onto the channel stops the writer, so `flush` and `close` resolve only
   * when nothing handed over was lost. Both also resolve with a handoff naming
   * the streams left open: to carry a stream on in another writer, in
   * another process for instance, give the handoff to
   * {@link AgentAdapter.adoptWriter}, which writes the stream's later events
   * to the same message. A new writer given those events without the handoff
   * opens new messages for them.
   * See {@link EventWriter}.
   * @param options - The writer's headers.
   * @returns The writer.
   * @throws {Ably.ErrorInfo} `InvalidArgument` when a header value is not a string, number, boolean or null.
   */
  newWriter(options?: WriterOptions): EventWriter<E>;
  /**
   * Give out an event writer that carries on the streams another writer left
   * open, as `newWriter` does otherwise. The handoff comes from that writer's
   * `flush` or `close`, and may have been stored and read back as JSON. A
   * later event of an adopted stream appends to the message the other writer
   * opened, and its end event ends that message, so each stream stays on one
   * serial. The first write to an
   * adopted stream reads its message back with the channel's `getMessage` and adopts it with `adoptMessageStream`,
   * so its message stream carries on from the message's content and sequence number; a
   * failed read stops the writer with the channel's error. Adopt a handoff
   * once the writer it came from has closed or been aborted. Otherwise both
   * writers write to the same messages. An empty handoff returns the same
   * writer as `newWriter`.
   * @param handoff - The handoff, from {@link EventWriterResult.handoff}.
   * @param options - The writer's headers.
   * @returns The writer.
   * @throws {Ably.ErrorInfo} `InvalidArgument` when the handoff is not one a writer gave out, when it names a stream and the channel has no `getMessage`, or when a header value is not a string, number, boolean or null.
   */
  adoptWriter(handoff: WriterHandoff, options?: WriterOptions): EventWriter<E>;
}

/**
 * The same type as {@link AgentAdapter}.
 * @deprecated Use {@link AgentAdapter}. Ably spells the term "adapter".
 * @template E - The adapter's event union.
 */
export type AgentAdaptor<E> = AgentAdapter<E>;

/**
 * Wrap a publish failure. A capability rejection gets its own code so an
 * application can tell a missing channel capability from a transient failure.
 * @param error - The thrown value.
 * @returns The wrapped error.
 */
const wrapPublishError = (error: unknown): Ably.ErrorInfo => {
  const cause = errorCause(error);
  const isPermission = cause?.statusCode === 401 || cause?.statusCode === 403;
  return new Ably.ErrorInfo(
    isPermission
      ? 'unable to publish; missing publish capability on the channel'
      : `unable to publish; ${errorMessage(error)}`,
    isPermission ? ErrorCode.InsufficientCapability : ErrorCode.WriteFailed,
    isPermission ? 401 : 500,
    cause,
  );
};

/**
 * An event writer over message streams of its own: `write` checks the event
 * and the writer's state at the call, and the message streams make the
 * writes in order and hold the failure that stops them.
 */
class DefaultEventWriter<E> implements EventWriter<E> {
  private readonly _write: WriteEvent<E>;
  private readonly _streams: MessageStreams;
  private _closed = false;
  private _aborted = false;
  /** The last error a call reported to the caller, which `await using` does not throw a second time. */
  private _reported: unknown;

  constructor(write: WriteEvent<E>, streams: MessageStreams) {
    this._write = write;
    this._streams = streams;
  }

  write(event: E): void {
    const { logger, stopped } = this._streams;
    if (stopped !== undefined) {
      this._reported = stopped;
      throw stopped;
    }
    if (this._aborted) {
      logger.error('EventWriter.write(); the writer was aborted');
      throw new Ably.ErrorInfo('unable to write event; the writer was aborted', ErrorCode.StreamClosed, 400);
    }
    if (this._closed) {
      logger.error('EventWriter.write(); the writer is closed');
      throw new Ably.ErrorInfo('unable to write event; the writer is closed', ErrorCode.StreamClosed, 400);
    }
    // Not awaited, since `write` returns before the channel answers. A
    // failure stops the message streams, which log it, and the next `write`,
    // `flush` and `close` report it.
    void settled(makeWrite(this._write, this._streams, event, 'write event', logger));
  }

  async flush(): Promise<EventWriterResult> {
    try {
      return await this._streams.flush();
    } catch (error) {
      this._reported = error;
      throw error;
    }
  }

  async close(): Promise<EventWriterResult> {
    this._closed = true;
    try {
      return await this._streams.close();
    } catch (error) {
      this._reported = error;
      throw error;
    }
  }

  abort(): void {
    this._aborted = true;
    this._streams.abort();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    if (this._aborted) return;
    const reported = this._reported;
    try {
      await this.close();
    } catch (error) {
      // Thrown again, the language would wrap it with the error leaving the
      // block in a SuppressedError that holds the same error twice.
      if (error !== reported) throw error;
    }
  }
}

/**
 * The adapter every provider factory returns: one provider's code for an
 * event, over one channel.
 */
class DefaultAgentAdapter<E> implements AgentAdapter<E> {
  private readonly _channel: ChannelWriter;
  private readonly _name: string;
  private readonly _agent: string;
  private readonly _write: WriteEvent<E>;
  private readonly _headers: MessageHeaders | undefined;
  private readonly _logger: Logger;
  private readonly _reportUsage: () => void;

  constructor(channel: ChannelWriter, name: string, agent: string, write: WriteEvent<E>, options: AgentAdapterOptions) {
    this._channel = channel;
    this._name = name;
    this._agent = agent;
    this._write = write;
    this._logger = (options.logger ?? makeLogger({ logLevel: LogLevel.Silent })).withContext({
      component: 'AgentAdapter',
      adapter: name,
    });
    this._headers = prepareHeaders(options.headers, 'create agent adapter');
    this._reportUsage = usageReporter(channel, agent, this._logger);
  }

  async send(event: E, options?: SendOptions): Promise<SendResult> {
    this._logger.trace('AgentAdapter.send();', { headers: Object.keys(options?.headers ?? {}) });
    const headers = mergeHeaders(this._headers, prepareHeaders(options?.headers, 'send'));
    const out: MessageWriter = {
      publish: async (data, publishOptions) =>
        this._publish(messageOf(this._name, data, headers, publishOptions?.ephemeral)),
      // eslint-disable-next-line @typescript-eslint/require-await -- the writes are async by contract, and this one settles at once
      patch: async () => {
        this._logger.error('AgentAdapter.send(); the event appends to a stream');
        throw new Ably.ErrorInfo(
          'unable to send; the event appends to a stream, which needs a pipe or an event writer',
          ErrorCode.InvalidArgument,
          400,
        );
      },
      // eslint-disable-next-line @typescript-eslint/require-await -- the writes are async by contract, and this one settles at once
      skip: async (type): Promise<undefined> => {
        this._logger.debug('AgentAdapter.send(); event kept off the channel', { type });
      },
    };
    const serial = await makeWrite(this._write, out, event, 'send', this._logger);
    this._logger.debug('AgentAdapter.send(); sent', { serial });
    return { serial };
  }

  async pipe(source: PipeSource<E>, options?: PipeOptions): Promise<PipeResult> {
    this._logger.trace('AgentAdapter.pipe();', { headers: Object.keys(options?.headers ?? {}) });
    // Checked before the source is read, so a rejected pipe has locked no
    // stream and called no iterator's return().
    const streams = this._messageStreams(prepareHeaders(options?.headers, 'pipe'));
    return pipeStream(source, this._write, streams, options?.signal);
  }

  pipeEach(source: PipeSource<E>, options?: PipeOptions): AsyncIterable<WrittenEvent<E>> {
    this._logger.trace('AgentAdapter.pipeEach();', { headers: Object.keys(options?.headers ?? {}) });
    const streams = this._messageStreams(prepareHeaders(options?.headers, 'pipe'));
    return pipeEachDriver(source, this._write, streams, options?.signal);
  }

  newWriter(options?: WriterOptions): EventWriter<E> {
    this._logger.trace('AgentAdapter.newWriter();', { headers: Object.keys(options?.headers ?? {}) });
    return new DefaultEventWriter(this._write, this._messageStreams(prepareHeaders(options?.headers, 'create writer')));
  }

  adoptWriter(handoff: WriterHandoff, options?: WriterOptions): EventWriter<E> {
    this._logger.trace('AgentAdapter.adoptWriter();', { headers: Object.keys(options?.headers ?? {}) });
    const headers = prepareHeaders(options?.headers, 'adopt writer');
    return new DefaultEventWriter(this._write, this._messageStreams(headers, handoff));
  }

  /**
   * Open message streams with a table of their own, for one pipe or writer.
   * @param headers - The call's headers, already checked, laid over the adapter's defaults.
   * @param handoff - Streams another writer left open, which these carry on.
   * @returns The message streams.
   * @throws {Ably.ErrorInfo} `InvalidArgument` when the handoff is not one a writer gave out, or names a stream and the channel has no `getMessage`.
   */
  private _messageStreams(headers: MessageHeaders | undefined, handoff?: WriterHandoff): MessageStreams {
    return new MessageStreams(this._channel, this._name, this._agent, {
      logger: this._logger,
      headers: mergeHeaders(this._headers, headers),
      ...(handoff !== undefined && { handoff }),
    });
  }

  /**
   * Publish one message and return its ack serial.
   * @param message - The message.
   * @returns The ack serial.
   * @throws {Ably.ErrorInfo} `InsufficientCapability` or `WriteFailed` when the publish fails; `InternalError` when the ack carries no serial.
   */
  private async _publish(message: Ably.Message): Promise<string> {
    this._reportUsage();
    let result: Ably.PublishResult;
    try {
      result = await this._channel.publish(message);
    } catch (error) {
      const wrapped = wrapPublishError(error);
      this._logger.error('AgentAdapter.send(); publish failed', { error: wrapped.message });
      throw wrapped;
    }
    const serial = result.serials[0] ?? undefined;
    if (serial === undefined) {
      this._logger.error('AgentAdapter.send(); no serial returned');
      throw new Ably.ErrorInfo('unable to send; no serial returned', ErrorCode.InternalError, 500);
    }
    return serial;
  }
}

/**
 * Create a provider's agent adapter over the provider's own code for one
 * event.
 * @param channel - The channel to publish on.
 * @param name - The name of every message the adapter publishes.
 * @param agent - The adapter's Ably-Agent entry, for the usage report.
 * @param write - The provider's code for one event: one call on the writes it is handed, or nothing for a type it does not know.
 * @param options - See {@link AgentAdapterOptions}.
 * @returns The adapter.
 * @throws {Ably.ErrorInfo} `InvalidArgument` when a default header value is not a string, number, boolean or null.
 */
export const createProviderAdapter = <E>(
  channel: ChannelWriter,
  name: string,
  agent: string,
  write: WriteEvent<E>,
  options: AgentAdapterOptions = {},
): AgentAdapter<E> => new DefaultAgentAdapter(channel, name, agent, write, options);

/**
 * An application's own event format: the name its messages go under, and the
 * code that says which write each event needs. It is what each provider's
 * adapter in this package is written as.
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
}

/** The Ably-Agent entry an adapter over an application's own format reports. */
const CUSTOM_ADAPTER_AGENT = 'ai-transport-custom';

/**
 * Check an application's event format before an adapter is built on it.
 * @param format - The format.
 * @param operation - The call it was given to, which completes the error message "unable to …".
 * @throws {Ably.ErrorInfo} `InvalidArgument` when the name is not a non-empty string or `write` is not a function.
 */
export const checkFormat = <E>(format: EventFormat<E>, operation: string): void => {
  // CAST: the format comes from the application, which may not be typed, so each field is checked.
  const { name, write } = format as { name?: unknown; write?: unknown };
  if (typeof name !== 'string' || name === '') {
    throw new Ably.ErrorInfo(`unable to ${operation}; the format needs a name`, ErrorCode.InvalidArgument, 400);
  }
  if (typeof write !== 'function') {
    throw new Ably.ErrorInfo(
      `unable to ${operation}; the format needs a write function`,
      ErrorCode.InvalidArgument,
      400,
    );
  }
};

/**
 * Create an agent adapter over an application's own event format and a
 * channel the application got from ably-js. It has the operations each
 * provider's adapter has, built the same way: use one of the provider
 * factories for a provider this package has one for.
 *
 * ```ts
 * const adapter = createAgentAdapter<MyEvent>(channel, {
 *   name: 'my-events',
 *   write: (out, event) => {
 *     switch (event.type) {
 *       case 'text-start':
 *         return out.publish(event, { starts: event.id });
 *       case 'text-delta':
 *         return out.patch(event.id, event, [{ op: 'append', path: '/delta', data: event.delta }]);
 *       case 'text-end':
 *         return out.publish(event, { ends: event.id });
 *       default:
 *         return undefined;
 *     }
 *   },
 * });
 * ```
 *
 * On its first write the adapter adds this SDK's Ably-Agent entries to the
 * channel's client, so that client's later requests carry them, and sends one
 * `/time` request to report them, unless the client already carries them.
 * The request does not delay the write, and its failure affects nothing.
 * @template E - The event union.
 * @param channel - The channel to publish on. An `Ably.RealtimeChannel` satisfies it.
 * @param format - The name of the adapter's messages and its code for one event.
 * @param options - See {@link AgentAdapterOptions}.
 * @returns The adapter.
 * @throws {Ably.ErrorInfo} `InvalidArgument` when the format has no name or no `write` function, or a default header value is not a string, number, boolean or null.
 */
export const createAgentAdapter = <E>(
  channel: ChannelWriter,
  format: EventFormat<E>,
  options: AgentAdapterOptions = {},
): AgentAdapter<E> => {
  checkFormat(format, 'create agent adapter');
  return createProviderAdapter(channel, format.name, CUSTOM_ADAPTER_AGENT, format.write, options);
};

/**
 * The same function as {@link createAgentAdapter}.
 * @deprecated Use {@link createAgentAdapter}. Ably spells the term "adapter".
 */
export const createAgentAdaptor = createAgentAdapter;
