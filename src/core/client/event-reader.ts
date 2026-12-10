/**
 * Event reader: turns what a channel delivers into the events an adapter
 * wrote, for a client adapter whose framework reads deltas.
 *
 * An adapter publishes each event as a message's `data`, and a stream of
 * deltas as one message: the first delta whole, then patches that append to
 * its text. A subscriber therefore receives a stream's message three ways. A
 * `message.create` carries the first delta. A `message.patch` carries the
 * text one or more later deltas added. A `message.update` carries the whole
 * message so far: the first delivery after an attach, a repair, or a message
 * read from history. The reader hands on, for each delivery, a delta event
 * carrying the text it has not handed on yet.
 *
 * Which events stream, where their text is and which event ends a stream are
 * the client adapter's to say, for its provider's events: it gives the reader
 * two functions, and the reader holds no list of its own.
 *
 * To do that it keeps, per stream message, the text it has handed on and the
 * `version.serial` it has read up to, which drops a delivery it has already
 * read, so history can overlap live delivery. It forgets a stream when the
 * event that ends it arrives. Every other event is handed on as it is and
 * never remembered.
 *
 * The Pub/Sub message stream numbers its writes, so the server applies none
 * after one that failed, and the text a repair carries always begins with the
 * text delivered before it. An update that does not is logged, and the reader
 * carries on from its text.
 *
 * The reader is internal. An application reads the channel with the Pub/Sub
 * SDK alone, and the package exports no reader.
 */

import * as Ably from '@ably/pubsub-core';

import { ErrorCode } from '../../errors.js';
import type { Logger } from '../../logger.js';
import { isRecord } from '../../utils.js';

/** What the reader keeps for one stream's message. */
interface StreamState {
  /** The stream's delta event, as its first delivery carried it. */
  event: Record<string, unknown>;
  /** The adapter's key for the stream, which the event that ends it names. */
  key: string;
  /** The JSON Pointer path of the event's text, as a patch names it. */
  path: string;
  /** The field of the event that holds its text. */
  field: string;
  /** The text handed on so far. */
  text: string;
  /** The `version.serial` read up to. A message never changed has its own serial as its version. */
  version: string;
}

/**
 * The error for a message of the adapter's that the reader cannot read.
 * @param reason - What is wrong with it.
 * @returns The error.
 */
const unreadable = (reason: string): Ably.ErrorInfo =>
  new Ably.ErrorInfo(`unable to read message; ${reason}`, ErrorCode.MessageDecodeFailed, 500);

/** A delta event's stream, as a client adapter tells it from the event. */
export interface DeltaStream {
  /** A key for the stream, the same one the event that ends it gives. */
  key: string;
  /** The top-level field of the event that holds its text. */
  field: string;
}

/** Options for {@link EventReader}. */
export interface EventReaderOptions<E> {
  /** The name of every message the adapter publishes; any other message is passed over. */
  messageName: string;
  /**
   * Says whether an event is a delta of a stream.
   * @param event - An event read off the channel.
   * @returns The stream it belongs to and the field of its text, or `undefined` for any other event.
   */
  streamOf: (event: E) => DeltaStream | undefined;
  /**
   * Says whether an event ends a stream.
   * @param event - An event read off the channel.
   * @returns The key of the stream it ends, or `undefined` when it ends none.
   */
  endOf: (event: E) => string | undefined;
  /** The client adapter's logger. */
  logger: Logger;
}

/** Reads one channel's messages into an adapter's events, for live delivery and history together. */
export class EventReader<E> {
  /** The streams in flight, by the serial of their message. */
  private readonly _streams = new Map<string, StreamState>();
  /** The serial of each stream in flight, by the adapter's key for it. */
  private readonly _serials = new Map<string, string>();
  private readonly _messageName: string;
  private readonly _streamOf: (event: E) => DeltaStream | undefined;
  private readonly _endOf: (event: E) => string | undefined;
  private readonly _logger: Logger;

  /**
   * @param options - See {@link EventReaderOptions}.
   */
  constructor(options: EventReaderOptions<E>) {
    this._messageName = options.messageName;
    this._streamOf = options.streamOf;
    this._endOf = options.endOf;
    this._logger = options.logger.withContext({ component: 'EventReader' });
  }

  /**
   * Read one message the channel delivered, live or from history.
   * @param message - The message.
   * @returns The event it carries, or `undefined` when it carries none: a message the adapter did not publish, a delivery already read, one that adds no text, or a delete.
   * @throws {Ably.ErrorInfo} `MessageDecodeFailed` when a message of the adapter's does not hold an object, or patches a stream in a way the adapter does not write.
   */
  read(message: Ably.InboundMessage): E | undefined {
    if (message.name !== this._messageName) return undefined;
    switch (message.action) {
      case 'message.create':
      case 'message.update': {
        return this._readWhole(message);
      }
      case 'message.patch': {
        return this._readPatch(message);
      }
      default: {
        return undefined;
      }
    }
  }

  /**
   * Read a delivery that carries a whole message.
   * @param message - The message.
   * @returns The event, or `undefined`.
   * @throws {Ably.ErrorInfo} `MessageDecodeFailed` when its `data` is not an object.
   */
  private _readWhole(message: Ably.InboundMessage): E | undefined {
    const data: unknown = message.data;
    if (!isRecord(data)) throw unreadable('its data is not an object');
    const event = this._asEvent(data);
    const ended = this._endOf(event);
    if (ended !== undefined) this._forget(ended);
    const stream = this._streamOf(event);
    const { serial } = message;
    // Without a serial there is nothing to follow a delta's message by, so
    // its text is handed on as it stands.
    if (stream === undefined || serial === undefined) return event;
    return this._readDelta(data, stream, serial, message.version.serial ?? serial);
  }

  /**
   * Read a whole delivery of a stream's message: the first sight of it, or an
   * update that carries all its text so far.
   * @param data - The delta event the message holds.
   * @param stream - The event's stream: its key, and the field of its text.
   * @param serial - The message's serial.
   * @param version - The delivery's version.
   * @returns The event with the text not handed on yet, or `undefined` when there is none.
   */
  private _readDelta(
    data: Record<string, unknown>,
    stream: DeltaStream,
    serial: string,
    version: string,
  ): E | undefined {
    const { key, field } = stream;
    const path = `/${field}`;
    const held = data[field];
    const text = typeof held === 'string' ? held : '';
    const state = this._streams.get(serial);
    if (state === undefined) {
      this._streams.set(serial, { event: data, key, path, field, text, version });
      this._serials.set(key, serial);
      return this._asEvent(data);
    }
    if (version <= state.version) return undefined;
    state.version = version;
    if (!text.startsWith(state.text)) {
      this._logger.warn('EventReader.read(); an update replaced text already handed on', { serial });
      state.text = text;
      return undefined;
    }
    const tail = text.slice(state.text.length);
    state.text = text;
    return tail === '' ? undefined : this._asEvent({ ...data, [field]: tail });
  }

  /**
   * Read a patch to a stream's message.
   * @param message - The `message.patch`.
   * @returns A delta event carrying the text the patch appends, or `undefined` when it appends none or patches a message the reader does not hold.
   * @throws {Ably.ErrorInfo} `MessageDecodeFailed` when the patch does anything but append to the stream's text.
   */
  private _readPatch(message: Ably.InboundMessage): E | undefined {
    const { serial } = message;
    const state = serial === undefined ? undefined : this._streams.get(serial);
    if (state === undefined) {
      this._logger.debug('EventReader.read(); passing over a patch to a message the reader does not hold', { serial });
      return undefined;
    }
    const version = message.version.serial;
    if (version === undefined) {
      this._logger.warn('EventReader.read(); passing over a patch with no version', { serial });
      return undefined;
    }
    if (version <= state.version) return undefined;
    let tail = '';
    for (const operation of message.patches?.data ?? []) {
      // CAST: Ably types an operation's `data` as `any`; the check narrows it.
      const appended = operation.data as unknown;
      if (operation.op !== 'append' || operation.path !== state.path || typeof appended !== 'string') {
        throw unreadable(`a patch to stream ${String(serial)} does not append to its text`);
      }
      tail += appended;
    }
    state.version = version;
    state.text += tail;
    return tail === '' ? undefined : this._asEvent({ ...state.event, [state.field]: tail });
  }

  /**
   * Forget the stream under a key, which the event that ends it named.
   * @param key - The adapter's key for the stream.
   */
  private _forget(key: string): void {
    const serial = this._serials.get(key);
    if (serial === undefined) return;
    this._serials.delete(key);
    this._streams.delete(serial);
  }

  /**
   * What a message of the adapter's carried, as an event.
   * @param data - The object the message held.
   * @returns The event.
   */
  private _asEvent(data: Record<string, unknown>): E {
    // CAST: wire trust boundary. The adapter publishes its events under this
    // message name, and the reader checks what it reads of one: for a delta,
    // the text its client adapter says it has.
    return data as unknown as E;
  }
}
