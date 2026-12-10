import * as Ably from '@ably/pubsub-core';

import { ErrorCode } from '../../errors.js';
import { type Logger, LogLevel, makeLogger } from '../../logger.js';
import { errorCause, errorMessage, settled } from '../../utils.js';
import type { AgentAdapterOptions, FlushResult, WriterHandoff } from './agent-adapter.js';
import type { ChannelWriter } from './channel-writer.js';
import { type MessageHeaders, prepareHeaders } from './headers.js';
import { usageReporter } from './usage.js';

interface OpenStream {
  serial: string;
  stream?: Ably.MessageStream;
}

interface PublishOptions {
  starts?: string;
  ends?: string;
  ephemeral?: boolean;
}

interface Unrepaired {
  key: string;
  serial: string;
  error: string;
}

const ABORTED = Symbol('aborted');

const invalidHandoff = (reason: string): Ably.ErrorInfo =>
  new Ably.ErrorInfo(`unable to create agent adapter; ${reason}`, ErrorCode.InvalidArgument, 400);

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
  new Ably.ErrorInfo('unable to use adapter; the adapter was aborted', ErrorCode.OperationCancelled, 400);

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
 * The channel as one agent adapter writes to it. The adapter's own code says
 * what each of its events needs, `publish` for an event that travels whole
 * and `append` for a delta of a stream, and this makes those writes in the
 * order they were called, under the adapter's message name and headers, with
 * one Pub/Sub message stream for each stream of deltas. Its `flush`, `close`
 * and `abort` are the adapter's.
 *
 * On its first write it adds this SDK's Ably-Agent entries to the channel's
 * client, so that client's later requests carry them, and sends one `/time`
 * request to report them, unless the client already carries them. The
 * request does not delay the write, and its failure affects nothing.
 */
export class MessageStreams implements AsyncDisposable {
  private readonly _channel: ChannelWriter;
  private readonly _name: string;
  private readonly _headers: MessageHeaders | undefined;
  private readonly _logger: Logger;
  private readonly _reportUsage: () => void;
  private readonly _streams: Map<string, OpenStream>;
  private readonly _abort = new AbortController();
  private readonly _abortion: Promise<typeof ABORTED>;
  private _lastWrite: Promise<void> = Promise.resolve();
  private _closing: Promise<FlushResult> | undefined;
  private _stopped: Ably.ErrorInfo | undefined;
  private _lastSerial: string | undefined;
  private _lastPublishSerial: string | undefined;

  /**
   * @param channel - The channel to write to. An `Ably.RealtimeChannel` satisfies it.
   * @param name - The name of every message the adapter publishes.
   * @param agent - The adapter's Ably-Agent entry, for the usage report.
   * @param options - The adapter's options.
   * @throws {Ably.ErrorInfo} `InvalidArgument` when a header value is not a string, number, boolean or null, when the handoff is not one an adapter gave out, or when it names a stream and the channel has no `getMessage`.
   */
  constructor(channel: ChannelWriter, name: string, agent: string, options: AgentAdapterOptions = {}) {
    this._logger = (options.logger ?? makeLogger({ logLevel: LogLevel.Silent })).withContext({
      component: 'AgentAdapter',
      adapter: name,
    });
    this._name = name;
    this._headers = prepareHeaders(options.headers);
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
   * The adapter's logger, for the pipe that writes through it.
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
   * The error that stopped the adapter, which each later write, flush and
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
   * @param options.starts - The key of the stream this event opens. A stream still open under the key was cut off before its end event, so it is closed and the key forgotten before the event is published, and the deltas after it open a message of their own. Nothing ends the cut-off message on the channel.
   * @param options.ends - The key of the stream this event ends, which is closed before the event is published.
   * @param options.ephemeral - Deliver the event to subscribers and do not store it.
   * @returns The ack serial of the publish.
   * @throws {Ably.ErrorInfo} The error that stops the adapter: the channel's error, as thrown, when it refuses the publish; `StreamedMessageFinalizeFailed` when the stream the event starts afresh or ends could not be repaired; `InternalError` when the ack carries no serial. `OperationCancelled` once aborted, and `StreamClosed` once closed.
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
   * @param key - The adapter's key for the stream.
   * @param data - The delta, which is the message's data when it opens the stream.
   * @param path - The JSON Pointer path of the delta's text inside `data`.
   * @param text - The delta's text.
   * @returns The serial of the stream's message.
   * @throws {Ably.ErrorInfo} The error that stops the adapter: the channel's error, as thrown, when it refuses the write or the read of an adopted message. `OperationCancelled` once aborted, and `StreamClosed` once closed.
   */
  async append(key: string, data: unknown, path: string, text: string): Promise<string> {
    return this._write(async () => this._append(key, data, path, text));
  }

  /**
   * Keep an event off the channel: write nothing for it, once the writes
   * called before it are made.
   * @param type - The event's type, for the log.
   * @returns Nothing, as the event lands on no message.
   * @throws {Ably.ErrorInfo} The error that stopped the adapter. `OperationCancelled` once aborted, and `StreamClosed` once closed.
   */
  async skip(type: string): Promise<undefined> {
    await this._write(() => {
      this._logger.debug('AgentAdapter.write(); event kept off the channel', { type });
    });
  }

  /**
   * The error for an event of a type the adapter does not know, such as one
   * the provider added after the adapter was written.
   * @param type - The event's type.
   * @returns The error, for the adapter to throw.
   */
  unknownEvent(type: string): Ably.ErrorInfo {
    this._logger.error('AgentAdapter.write(); unknown event type', { type });
    return new Ably.ErrorInfo(`unable to write event; unknown type '${type}'`, ErrorCode.InvalidArgument, 400);
  }

  /**
   * The adapter's `flush`: wait for the writes called so far to be made and
   * acknowledged, and repair what did not land.
   * @returns The serial of the message the last write landed on, and the streams left open.
   * @throws {Ably.ErrorInfo} The error that stopped the adapter; `StreamedMessageFinalizeFailed` when a stream could not be repaired, with the stream's error as `cause`; `OperationCancelled` once aborted.
   */
  async flush(): Promise<FlushResult> {
    this._logger.trace('AgentAdapter.flush();');
    return this._closing ?? this._inOrder(async () => this._flushHeld());
  }

  /**
   * The adapter's `close`: flush, let go of each stream once it has settled,
   * and refuse later writes. A stream stays open on the channel and in the
   * handoff, and nothing is held for it here. The streams are settled and
   * let go even after a write has stopped the adapter.
   * @returns As {@link MessageStreams.flush}.
   * @throws {Ably.ErrorInfo} As {@link MessageStreams.flush}.
   */
  async close(): Promise<FlushResult> {
    this._logger.trace('AgentAdapter.close();');
    this._closing ??= this._inOrder(async () => this._closeHeld());
    return this._closing;
  }

  /**
   * The adapter's `abort`: stop immediately. Make no further channel call,
   * wait for no ack, repair nothing, and end nothing. A write, flush or close
   * in progress, and every later one, fails; a close that had already settled
   * keeps its outcome. Calling it again does nothing.
   */
  abort(): void {
    this._logger.trace('AgentAdapter.abort();');
    if (this._abort.signal.aborted) return;
    this._abort.abort();
    for (const open of this._streams.values()) {
      open.stream?.abort();
      open.stream = undefined;
    }
    this._logger.debug('AgentAdapter.abort(); aborted', { openStreams: this._streams.size });
  }

  /**
   * Close, for `await using`, unless the adapter was aborted. A failure that
   * had already stopped the adapter is not thrown again: the call that met it
   * rejected with it, and that rejection is what leaves the block.
   * @throws {Ably.ErrorInfo} As {@link MessageStreams.close}, for a failure the close itself meets.
   */
  async [Symbol.asyncDispose](): Promise<void> {
    if (this._abort.signal.aborted) return;
    if (this._stopped === undefined) {
      await this.close();
      return;
    }
    await settled(this.close());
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
    this._logger.trace('AgentAdapter.write();');
    if (this._closing !== undefined && !this._abort.signal.aborted) {
      this._logger.error('AgentAdapter.write(); the adapter is closed');
      throw new Ably.ErrorInfo('unable to write; the adapter is closed', ErrorCode.StreamClosed, 400);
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
        this._logger.error('AgentAdapter.write(); failed, the adapter has stopped', { error: this._stopped.message });
      }
      throw this._stopped;
    }
  }

  private async _flushHeld(): Promise<FlushResult> {
    this._throwIfStopped();
    for (const unrepaired of await this._settle(async (stream) => stream.flush())) {
      this._logger.error('AgentAdapter.flush(); a stream could not be repaired', unrepaired);
    }
    const result = this._result();
    this._logger.debug('AgentAdapter.flush(); done', {
      serial: result.serial,
      openStreams: result.handoff.streams.length,
    });
    return result;
  }

  private async _closeHeld(): Promise<FlushResult> {
    for (const unrepaired of await this._settle(async (stream) => stream.close())) {
      this._logger.error('AgentAdapter.close(); a stream could not be repaired', unrepaired);
    }
    for (const open of this._streams.values()) open.stream = undefined;
    const result = this._result();
    this._logger.debug('AgentAdapter.close(); done', {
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

  private _result(): FlushResult {
    this._throwIfStopped();
    return {
      serial: this._lastSerial,
      handoff: { streams: [...this._streams].map(([key, { serial }]) => ({ key, serial })) },
    };
  }

  private _message(data: unknown, ephemeral?: boolean): Ably.Message {
    const extras: Record<string, unknown> = {};
    if (this._headers !== undefined) extras.headers = this._headers;
    if (ephemeral === true) extras.ephemeral = true;
    return Object.keys(extras).length === 0 ? { name: this._name, data } : { name: this._name, data, extras };
  }

  private async _publish(data: unknown, options: PublishOptions): Promise<string> {
    this._reportUsage();
    if (options.starts !== undefined) await this._startAfresh(options.starts);
    if (options.ends !== undefined) await this._end(options.ends);
    const result = await this._channel.publish(this._message(data, options.ephemeral));
    const serial = result.serials[0] ?? undefined;
    if (serial === undefined) {
      throw new Ably.ErrorInfo('unable to write; the publish returned no serial', ErrorCode.InternalError, 500);
    }
    this._lastSerial = serial;
    this._lastPublishSerial = serial;
    return serial;
  }

  private async _append(key: string, data: unknown, path: string, text: string): Promise<string> {
    this._reportUsage();
    const stream = await this._live(key);
    if (stream === undefined) {
      const opened = await this._channel.newMessageStream(this._message(data));
      if (this._abort.signal.aborted) {
        opened.abort();
        throw aborted();
      }
      this._streams.set(key, { serial: opened.serial, stream: opened });
      this._logger.debug('AgentAdapter.write(); stream opened', { key, serial: opened.serial });
      this._lastSerial = opened.serial;
      this._lastPublishSerial = opened.serial;
      return opened.serial;
    }
    if (text !== '') stream.patch({ patches: { data: [{ op: 'append', path, data: text }] } });
    this._lastSerial = stream.serial;
    return stream.serial;
  }

  private async _startAfresh(key: string): Promise<void> {
    const serial = await this._closeAndForget(key);
    if (serial !== undefined) {
      this._logger.warn('AgentAdapter.write(); stream left without its end, another starts under its key', {
        key,
        serial,
      });
    }
  }

  private async _end(key: string): Promise<void> {
    const serial = await this._closeAndForget(key);
    if (serial !== undefined) this._logger.debug('AgentAdapter.write(); stream ended', { key, serial });
  }

  private async _closeAndForget(key: string): Promise<string | undefined> {
    const open = this._streams.get(key);
    if (open === undefined) return undefined;
    if (open.stream !== undefined) await this._closeBeforePublish(key, open, open.stream);
    this._streams.delete(key);
    return open.serial;
  }

  private async _closeBeforePublish(key: string, open: OpenStream, stream: Ably.MessageStream): Promise<void> {
    this._logger.trace('AgentAdapter.write(); closing the stream before the message that follows it', { key });
    try {
      await stream.close();
    } catch (error) {
      this._throwIfAborted();
      open.stream = undefined;
      const unrepaired = repairFailed(error);
      this._stopped ??= unrepaired;
      this._logger.error('AgentAdapter.write(); a stream could not be repaired', {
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
    this._logger.trace('AgentAdapter.write(); reading back an adopted stream', { key, serial: open.serial });
    const message = await this._channel.getMessage(open.serial);
    this._throwIfAborted();
    const stream = await this._channel.adoptMessageStream(message);
    if (this._abort.signal.aborted) {
      stream.abort();
      throw aborted();
    }
    open.stream = stream;
    this._logger.debug('AgentAdapter.write(); stream adopted', { key, serial: open.serial });
    return stream;
  }
}
