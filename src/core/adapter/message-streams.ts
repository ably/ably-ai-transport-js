import * as Ably from '@ably/pubsub-core';

import { ErrorCode } from '../../errors.js';
import { type Logger, LogLevel, makeLogger } from '../../logger.js';
import { errorCause, errorMessage, isRecord, settled } from '../../utils.js';
import { extrasInState } from '../stream-state.js';
import type { EventWriterResult, WriterHandoff } from './agent-adapter.js';
import type { ChannelWriter } from './channel-writer.js';
import type { MessageHeaders } from './headers.js';
import { usageReporter } from './usage.js';

interface OpenStream {
  serial: string;
  stream?: Ably.MessageStream;
}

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
 * A Pub/Sub patch operation that appends text to the string at a path of a
 * message's `data`: the one operation a stream's delta makes.
 */
export type AppendOperation = Ably.MessagePatchDataOperation & {
  /** The operation, which is always `append`. */
  op: 'append';
  /** The JSON Pointer path of the string, inside the message's `data`. */
  path: string;
  /** The text to append. */
  data: string;
};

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
   * @param data - The delta, which is the message's data when it opens the stream. It already holds the text the operations append.
   * @param operations - The appends that add the delta's text to the stream's message, as Pub/Sub patch operations.
   * @returns The serial of the stream's message.
   * @throws {Ably.ErrorInfo} The error that stops the writer: the channel's error, as thrown, when it refuses the write or the read of an adopted message. `OperationCancelled` once aborted, and `StreamClosed` once closed. `InvalidArgument` from `send`, which holds no stream.
   */
  patch(key: string, data: unknown, operations: AppendOperation[]): Promise<string>;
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

/** What a {@link MessageStreams} takes beside its channel and names. */
export interface MessageStreamsOptions {
  /** Logger for the writer's diagnostics. Silent when omitted. */
  logger?: Logger;
  /** Headers for every message published or opened, already checked. */
  headers?: MessageHeaders;
  /** The streams another writer left open, to carry on in the same messages. */
  handoff?: WriterHandoff;
}

/**
 * The message an adapter publishes for an event.
 * @param name - The adapter's message name.
 * @param data - The event.
 * @param headers - The headers to carry under `extras.headers`, or `undefined` for none.
 * @param ephemeral - Flag the message ephemeral under `extras`.
 * @returns The message.
 */
export const messageOf = (
  name: string,
  data: unknown,
  headers: MessageHeaders | undefined,
  ephemeral?: boolean,
): Ably.Message => {
  const extras: Record<string, unknown> = {};
  if (headers !== undefined) extras.headers = headers;
  if (ephemeral === true) extras.ephemeral = true;
  return Object.keys(extras).length === 0 ? { name, data } : { name, data, extras };
};

/**
 * The type an error names for an event: its `type`, or what JavaScript calls
 * the value when it has none to read.
 * @param event - The event.
 * @returns The type.
 */
export const typeOf = (event: unknown): string => (isRecord(event) ? String(event.type) : typeof event);

/**
 * Make an event's write through a provider's own code, or refuse an event of
 * a type it has no case for, such as one the provider added after the adapter
 * was written.
 * @param write - The provider's code for one event.
 * @param out - The writes it makes them on.
 * @param event - The event.
 * @param operation - The call the write serves, which completes the error message "unable to …".
 * @param logger - Logger for the refusal.
 * @returns The write, not yet settled.
 * @throws {Ably.ErrorInfo} `InvalidArgument` for an event of an unknown type, with nothing written.
 */
export const makeWrite = <E, W>(
  write: (out: MessageWriter, event: E) => W | undefined,
  out: MessageWriter,
  event: E,
  operation: 'send' | 'pipe' | 'write event',
  logger: Logger,
): W => {
  const written = write(out, event);
  if (written !== undefined) return written;
  const type = typeOf(event);
  logger.error('makeWrite(); unknown event type', { operation, type });
  throw new Ably.ErrorInfo(`unable to ${operation}; unknown type '${type}'`, ErrorCode.InvalidArgument, 400);
};

interface Unrepaired {
  key: string;
  serial: string;
  error: string;
}

const ABORTED = Symbol('aborted');

const invalidHandoff = (reason: string): Ably.ErrorInfo =>
  new Ably.ErrorInfo(`unable to adopt writer; ${reason}`, ErrorCode.InvalidArgument, 400);

const adoptedStreams = (handoff: WriterHandoff | undefined): Map<string, OpenStream> => {
  const adopted = new Map<string, OpenStream>();
  if (handoff === undefined) return adopted;
  // CAST: the handoff may have been read back from JSON, so its shape is checked rather than trusted.
  const streams = (handoff as { streams?: unknown } | null)?.streams;
  if (!Array.isArray(streams)) throw invalidHandoff('the handoff has no streams array');
  for (const entry of streams) {
    // CAST: each entry is checked field by field below.
    const { key, serial } = (entry ?? {}) as { key?: unknown; serial?: unknown };
    if (typeof key !== 'string' || typeof serial !== 'string' || serial === '' || adopted.has(key)) {
      throw invalidHandoff('each stream in the handoff needs a key of its own and a serial');
    }
    adopted.set(key, { serial });
  }
  return adopted;
};

const aborted = (): Ably.ErrorInfo =>
  new Ably.ErrorInfo('unable to use writer; the writer was aborted', ErrorCode.OperationCancelled, 400);

const failure = (error: unknown): Ably.ErrorInfo =>
  error instanceof Ably.ErrorInfo
    ? error
    : new Ably.ErrorInfo(`unable to write; ${errorMessage(error)}`, ErrorCode.InternalError, 500);

const repairFailed = (error: unknown): Ably.ErrorInfo =>
  new Ably.ErrorInfo(
    `unable to repair stream; a write to its message failed and the message could not be repaired: ${errorMessage(error)}`,
    ErrorCode.StreamedMessageFinalizeFailed,
    500,
    errorCause(error),
  );

/**
 * The channel as one event writer writes to it: an adapter's `newWriter` and
 * `adoptWriter` give out a writer over one of these, and each pipe writes
 * through one of its own. The provider's own code says what each of its
 * events needs, `publish` for an event that travels whole and `append` for a
 * delta of a stream, and this makes those writes in the order they were
 * called, under the adapter's message name and the writer's headers, with
 * one Pub/Sub message stream for each stream of deltas. It holds the table
 * of the streams its events have open. Its `flush`, `close` and `abort` are
 * the writer's.
 *
 * Each stream's message says what state the stream is in, under
 * `extras.ai.streamState` (`../stream-state.ts`): `streaming` from the delta
 * that opens it, `complete` from the event that ends it, and `aborted` when
 * the stream is given up before its end. A stream is given up when another
 * starts under its key, when a pipe stops with it open, and when it could not
 * be repaired. `close` and `abort` give up nothing, so a stream they leave
 * open stays `streaming` for the writer that adopts it.
 *
 * On its first write it adds this SDK's Ably-Agent entries to the channel's
 * client, so that client's later requests carry them, and sends one `/time`
 * request to report them, unless the client already carries them. The
 * request does not delay the write, and its failure affects nothing.
 */
export class MessageStreams implements MessageWriter {
  private readonly _channel: ChannelWriter;
  private readonly _name: string;
  private readonly _headers: MessageHeaders | undefined;
  private readonly _logger: Logger;
  private readonly _reportUsage: () => void;
  private readonly _streams: Map<string, OpenStream>;
  private readonly _abort = new AbortController();
  private readonly _abortion: Promise<typeof ABORTED>;
  private _lastWrite: Promise<void> = Promise.resolve();
  private _closing: Promise<EventWriterResult> | undefined;
  private _stopped: Ably.ErrorInfo | undefined;
  private _lastSerial: string | undefined;
  private _lastPublishSerial: string | undefined;

  /**
   * @param channel - The channel to write to. An `Ably.RealtimeChannel` satisfies it.
   * @param name - The name of every message the adapter publishes.
   * @param agent - The adapter's Ably-Agent entry, for the usage report.
   * @param options - The logger, the headers and the handoff.
   * @throws {Ably.ErrorInfo} `InvalidArgument` when the handoff is not one a writer gave out, or when it names a stream and the channel has no `getMessage`.
   */
  constructor(channel: ChannelWriter, name: string, agent: string, options: MessageStreamsOptions = {}) {
    this._logger = (options.logger ?? makeLogger({ logLevel: LogLevel.Silent })).withContext({
      component: 'EventWriter',
      adapter: name,
    });
    this._name = name;
    this._headers = options.headers;
    this._streams = adoptedStreams(options.handoff);
    if (this._streams.size > 0 && channel.getMessage === undefined) {
      throw invalidHandoff('the channel has no getMessage, so it cannot read an adopted message back');
    }
    this._channel = channel;
    this._reportUsage = usageReporter(channel, agent, this._logger);
    const { signal } = this._abort;
    this._abortion = new Promise((resolve) => {
      signal.addEventListener(
        'abort',
        () => {
          resolve(ABORTED);
        },
        { once: true },
      );
    });
  }

  /**
   * The writer's logger, for the pipe that writes through it.
   * @returns The logger.
   */
  get logger(): Logger {
    return this._logger;
  }

  /**
   * The ack serial of the last publish, the publish that opens a stream
   * included, or `undefined` when nothing was published.
   * @returns The serial.
   */
  get lastPublishSerial(): string | undefined {
    return this._lastPublishSerial;
  }

  /**
   * The error that stopped the writer, which each later write, flush and
   * close fails with, or `undefined` while nothing has stopped it. A caller
   * that hands a write over without awaiting it learns here that an earlier
   * one failed.
   * @returns The error.
   */
  get stopped(): Ably.ErrorInfo | undefined {
    return this._stopped;
  }

  /**
   * Publish an event whole, as a message of its own, once the writes called
   * before it are made.
   * @param data - The event, as the message's data.
   * @param options - How the message is published.
   * @param options.starts - The key of the stream this event opens. A stream still open under the key was cut off before its end event, so its message is set `aborted`, it is closed and the key forgotten before the event is published, and the deltas after it open a message of their own.
   * @param options.ends - The key of the stream this event ends, whose message is set `complete` and closed before the event is published.
   * @param options.ephemeral - Deliver the event to subscribers and do not store it.
   * @returns The ack serial of the publish.
   * @throws {Ably.ErrorInfo} The error that stops the writer: the channel's error, as thrown, when it refuses the publish; `StreamedMessageFinalizeFailed` when the stream the event starts afresh or ends could not be repaired; `InternalError` when the ack carries no serial. `OperationCancelled` once aborted, and `StreamClosed` once closed.
   */
  async publish(data: unknown, options: PublishOptions = {}): Promise<string> {
    return this._write(async () => this._publish(data, options));
  }

  /**
   * Write a delta to its stream, once the writes called before it are made.
   * The stream's first delta is published whole and opens the stream's
   * message, and resolves once the channel has acknowledged it. A later one
   * appends its text to that message and resolves without waiting for the
   * channel.
   * @param key - The provider's key for the stream.
   * @param data - The delta, which is the message's data when it opens the stream.
   * @param operations - The appends that add the delta's text to the stream's message.
   * @returns The serial of the stream's message.
   * @throws {Ably.ErrorInfo} The error that stops the writer: the channel's error, as thrown, when it refuses the write or the read of an adopted message. `OperationCancelled` once aborted, and `StreamClosed` once closed.
   */
  async patch(key: string, data: unknown, operations: AppendOperation[]): Promise<string> {
    return this._write(async () => this._patch(key, data, operations));
  }

  /**
   * Keep an event off the channel: write nothing for it, once the writes
   * called before it are made.
   * @param type - The event's type, for the log.
   * @returns Nothing, as the event lands on no message.
   * @throws {Ably.ErrorInfo} The error that stopped the writer. `OperationCancelled` once aborted, and `StreamClosed` once closed.
   */
  async skip(type: string): Promise<undefined> {
    await this._write(() => {
      this._logger.debug('EventWriter.write(); event kept off the channel', { type });
    });
  }

  /**
   * The writer's `flush`: wait for the writes called so far to be made and
   * acknowledged, and repair what did not land.
   * @returns The serial of the message the last write landed on, and the streams left open.
   * @throws {Ably.ErrorInfo} The error that stopped the writer; `StreamedMessageFinalizeFailed` when a stream could not be repaired, with the stream's error as `cause`; `OperationCancelled` once aborted.
   */
  async flush(): Promise<EventWriterResult> {
    this._logger.trace('EventWriter.flush();');
    return this._closing ?? this._inOrder(async () => this._flushHeld());
  }

  /**
   * The writer's `close`: flush, let go of each stream once it has settled,
   * and refuse later writes. A stream stays open on the channel and in the
   * handoff, and nothing is held for it here. The streams are settled and
   * let go even after a write has stopped the writer.
   * @returns As {@link MessageStreams.flush}.
   * @throws {Ably.ErrorInfo} As {@link MessageStreams.flush}.
   */
  async close(): Promise<EventWriterResult> {
    this._logger.trace('EventWriter.close();');
    this._closing ??= this._inOrder(async () => this._closeHeld(false));
    return this._closing;
  }

  /**
   * A pipe's close: as {@link MessageStreams.close}, but each stream still
   * open is given up, since a pipe hands its streams to no one. Its message
   * is set `aborted` before it is closed, and the handoff names no stream.
   * @returns As {@link MessageStreams.flush}, with an empty handoff.
   * @throws {Ably.ErrorInfo} As {@link MessageStreams.flush}.
   */
  async closeAborting(): Promise<EventWriterResult> {
    this._logger.trace('EventWriter.closeAborting();');
    this._closing ??= this._inOrder(async () => this._closeHeld(true));
    return this._closing;
  }

  /**
   * The writer's `abort`: stop immediately. Make no further channel call,
   * wait for no ack, repair nothing, and end nothing. A write, flush or close
   * in progress, and every later one, fails; a close that had already settled
   * keeps its outcome. Calling it again does nothing.
   */
  abort(): void {
    this._logger.trace('EventWriter.abort();');
    if (this._abort.signal.aborted) return;
    this._abort.abort();
    for (const open of this._streams.values()) {
      open.stream?.abort();
      open.stream = undefined;
    }
    this._logger.debug('EventWriter.abort(); aborted', { openStreams: this._streams.size });
  }

  private _throwIfAborted(): void {
    if (this._abort.signal.aborted) throw this._stopped ?? aborted();
  }

  private _throwIfStopped(): void {
    if (this._stopped !== undefined) throw this._stopped;
  }

  private async _inOrder<T>(make: () => Promise<T>): Promise<T> {
    const made = this._after(this._lastWrite, make);
    this._lastWrite = settled(made);
    const result = await Promise.race([made, this._abortion]);
    if (result === ABORTED) throw this._stopped ?? aborted();
    return result;
  }

  private async _after<T>(previous: Promise<void>, make: () => Promise<T>): Promise<T> {
    await previous;
    this._throwIfAborted();
    return make();
  }

  private async _write<T>(make: () => T | Promise<T>): Promise<T> {
    this._logger.trace('EventWriter.write();');
    if (this._closing !== undefined && !this._abort.signal.aborted) {
      this._logger.error('EventWriter.write(); the writer is closed');
      throw new Ably.ErrorInfo('unable to write; the writer is closed', ErrorCode.StreamClosed, 400);
    }
    return this._inOrder(async () => this._makeOrStop(make));
  }

  private async _makeOrStop<T>(make: () => T | Promise<T>): Promise<T> {
    this._throwIfStopped();
    try {
      return await make();
    } catch (error) {
      this._throwIfAborted();
      if (this._stopped === undefined) {
        this._stopped = failure(error);
        this._logger.error('EventWriter.write(); failed, the writer has stopped', { error: this._stopped.message });
      }
      throw this._stopped;
    }
  }

  private async _flushHeld(): Promise<EventWriterResult> {
    this._throwIfStopped();
    for (const unrepaired of await this._settle(async (stream) => stream.flush())) {
      this._logger.error('EventWriter.flush(); a stream could not be repaired', unrepaired);
    }
    const result = this._result();
    this._logger.debug('EventWriter.flush(); done', {
      serial: result.serial,
      openStreams: result.handoff.streams.length,
    });
    return result;
  }

  private async _closeHeld(abortOpen: boolean): Promise<EventWriterResult> {
    const closeOne = async (stream: Ably.MessageStream): Promise<void> =>
      abortOpen ? this._endStream(stream, 'aborted') : stream.close();
    for (const unrepaired of await this._settle(closeOne)) {
      this._logger.error('EventWriter.close(); a stream could not be repaired', unrepaired);
    }
    if (abortOpen) {
      if (this._streams.size > 0) {
        this._logger.warn('EventWriter.close(); streams left without their end, aborted', {
          serials: [...this._streams.values()].map(({ serial }) => serial),
        });
      }
      this._streams.clear();
    }
    for (const open of this._streams.values()) open.stream = undefined;
    const result = this._result();
    this._logger.debug('EventWriter.close(); done', {
      serial: result.serial,
      openStreams: result.handoff.streams.length,
    });
    return result;
  }

  private async _settle(settleOne: (stream: Ably.MessageStream) => Promise<void>): Promise<Unrepaired[]> {
    const unrepaired: Unrepaired[] = [];
    await Promise.all(
      [...this._streams].map(async ([key, { serial, stream }]) => {
        if (stream === undefined) return;
        try {
          await settleOne(stream);
        } catch (error) {
          this._throwIfAborted();
          this._stopped ??= repairFailed(error);
          unrepaired.push({ key, serial, error: errorMessage(error) });
        }
      }),
    );
    this._throwIfAborted();
    return unrepaired;
  }

  private _result(): EventWriterResult {
    this._throwIfStopped();
    return {
      serial: this._lastSerial,
      handoff: { streams: [...this._streams].map(([key, { serial }]) => ({ key, serial })) },
    };
  }

  private async _publish(data: unknown, options: PublishOptions): Promise<string> {
    this._reportUsage();
    if (options.starts !== undefined) await this._startAfresh(options.starts);
    if (options.ends !== undefined) await this._end(options.ends);
    const result = await this._channel.publish(messageOf(this._name, data, this._headers, options.ephemeral));
    const serial = result.serials[0] ?? undefined;
    if (serial === undefined) {
      throw new Ably.ErrorInfo('unable to write; the publish returned no serial', ErrorCode.InternalError, 500);
    }
    this._lastSerial = serial;
    this._lastPublishSerial = serial;
    return serial;
  }

  private async _patch(key: string, data: unknown, operations: AppendOperation[]): Promise<string> {
    this._reportUsage();
    const stream = await this._live(key);
    if (stream === undefined) {
      const message = messageOf(this._name, data, this._headers);
      // CAST: Ably types `extras` as `any`; `messageOf` set it to the headers, or left it out.
      message.extras = extrasInState(message.extras as unknown, 'streaming');
      const opened = await this._channel.newMessageStream(message);
      if (this._abort.signal.aborted) {
        opened.abort();
        throw aborted();
      }
      this._streams.set(key, { serial: opened.serial, stream: opened });
      this._logger.debug('EventWriter.write(); stream opened', { key, serial: opened.serial });
      this._lastSerial = opened.serial;
      this._lastPublishSerial = opened.serial;
      return opened.serial;
    }
    const appends = operations.filter((operation) => operation.data !== '');
    if (appends.length > 0) stream.patch({ patches: { data: appends } });
    this._lastSerial = stream.serial;
    return stream.serial;
  }

  private async _startAfresh(key: string): Promise<void> {
    const serial = await this._endAndForget(key, 'aborted');
    if (serial !== undefined) {
      this._logger.warn('EventWriter.write(); stream left without its end, aborted as another starts under its key', {
        key,
        serial,
      });
    }
  }

  private async _end(key: string): Promise<void> {
    const serial = await this._endAndForget(key, 'complete');
    if (serial !== undefined) this._logger.debug('EventWriter.write(); stream ended', { key, serial });
  }

  private async _endAndForget(key: string, state: 'complete' | 'aborted'): Promise<string | undefined> {
    const open = this._streams.get(key);
    if (open === undefined) return undefined;
    // An adopted stream not yet written to is read back here, since its
    // message has to be told its state.
    const stream = await this._live(key);
    if (stream !== undefined) await this._endBeforePublish(key, open, stream, state);
    this._streams.delete(key);
    return open.serial;
  }

  /**
   * Set a stream's message to the state it ends in, and close the stream.
   * The state is one update of the message's `extras`, which leaves its
   * `data` as it is. A stream that cannot take it, or cannot be repaired, is
   * missing text for good, so its message is set `aborted` with the Pub/Sub
   * message stream's abort message, which the server applies whatever write
   * before it failed. That update is best effort: the stream does not report
   * its failure, and the error thrown here is the one that says the stream
   * could not be repaired.
   * @param stream - The stream.
   * @param state - The state it ends in.
   */
  private async _endStream(stream: Ably.MessageStream, state: 'complete' | 'aborted'): Promise<void> {
    try {
      // CAST: Ably types `extras` as `any`; `extrasInState` reads the headers off it.
      stream.update({ extras: extrasInState(stream.message.extras as unknown, state) });
      await stream.close();
    } catch (error) {
      // CAST: as above.
      stream.abort({ extras: extrasInState(stream.message.extras as unknown, 'aborted') });
      throw error;
    }
  }

  private async _endBeforePublish(
    key: string,
    open: OpenStream,
    stream: Ably.MessageStream,
    state: 'complete' | 'aborted',
  ): Promise<void> {
    this._logger.trace('EventWriter.write(); ending the stream before the message that follows it', { key, state });
    try {
      await this._endStream(stream, state);
    } catch (error) {
      this._throwIfAborted();
      open.stream = undefined;
      const unrepaired = repairFailed(error);
      this._stopped ??= unrepaired;
      this._logger.error('EventWriter.write(); a stream could not be repaired', {
        key,
        serial: open.serial,
        error: errorMessage(error),
      });
      throw unrepaired;
    }
    this._throwIfAborted();
  }

  private async _live(key: string): Promise<Ably.MessageStream | undefined> {
    const open = this._streams.get(key);
    if (open === undefined || open.stream !== undefined || this._channel.getMessage === undefined) return open?.stream;
    this._logger.trace('EventWriter.write(); reading back an adopted stream', { key, serial: open.serial });
    const message = await this._channel.getMessage(open.serial);
    this._throwIfAborted();
    const stream = await this._channel.adoptMessageStream(message);
    if (this._abort.signal.aborted) {
      stream.abort();
      throw aborted();
    }
    open.stream = stream;
    this._logger.debug('EventWriter.write(); stream adopted', { key, serial: open.serial });
    return stream;
  }
}
