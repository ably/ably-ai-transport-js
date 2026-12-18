/**
 * Event reader: turns what a channel delivers into the events an adapter
 * wrote.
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
 * It needs no account of the provider's events to do that. A patch names the
 * path of the text it appends to, and an update is compared with the message
 * as the reader holds it: a string the update extends has been appended to.
 * So the one thing the reader relies on is that a stream only appends to
 * strings, which is all an adapter's writes can do.
 *
 * A patch is applied with `applyMessagePatch` from `@ably/pubsub-core`, the
 * function the Pub/Sub SDK's own `Message.applyPatch` calls.
 *
 * The reader holds each message it reads by its serial, with the
 * `version.serial` it has read up to, which drops a delivery it has already
 * read, so history can overlap live delivery. A stream's message says when
 * the stream has ended, under `extras.ai.streamState`, and the reader then
 * lets go of the message's content and keeps only its version. A stream
 * whose writer stopped without ending it never says so, and a message
 * published whole carries no state, so the reader holds the content of both,
 * up to a cap, and lets go of the message read longest ago first.
 *
 * The Pub/Sub message stream numbers its writes, so the server applies none
 * after one that failed, and the text a repair carries always begins with the
 * text delivered before it. An update that does not is logged, and the reader
 * carries on from what the update holds.
 */

import * as Ably from '@ably/pubsub-core';

import { ErrorCode } from '../../errors.js';
import { type Logger, LogLevel, makeLogger } from '../../logger.js';
import { isRecord } from '../../utils.js';
import { hasEnded } from '../stream-state.js';

/** The number of messages a reader holds unless told otherwise. */
const DEFAULT_MAX_HELD = 1000;

/** Options for {@link createEventReader}. */
export interface EventReaderOptions {
  /** Logger for diagnostic output. Defaults to a silent logger. */
  logger?: Logger;
  /**
   * The most messages the reader holds at once. A patch to a message it has
   * let go is passed over, so the cap must cover the messages that can still
   * be growing at one time. A stream that has ended counts as one message,
   * though the reader keeps none of its content. Defaults to 1000.
   */
  maxHeld?: number;
}

/** What an {@link EventReader} hands on for one delivery. */
export interface EventDelivery<E> {
  /**
   * The event. For a stream's delta it carries, where the stream's text is,
   * only the text this delivery added.
   */
  event: E;
  /**
   * The event's message as it now stands: the delivery, and for a patch, the
   * message it patches with its headers and all its text so far.
   */
  message: Ably.InboundMessage;
}

/** Reads one channel's messages into an adapter's events, for live delivery and history together. */
export interface EventReader<E> {
  /**
   * Read one message the channel delivered, live or from history. Pass every
   * message in the order the channel delivers it.
   * @param message - The message.
   * @returns The event it carries with its message, or `undefined` when it carries none: a message the adapter did not publish, a delivery already read, one that adds no text, a patch to a message the reader does not hold or to a stream that has ended, or a delete.
   * @throws {Ably.ErrorInfo} `MessageDecodeFailed` when a message of the adapter's does not hold an object, or a patch does anything but append to a string the message holds.
   */
  read(message: Ably.InboundMessage): EventDelivery<E> | undefined;
}

/** What the reader keeps for one message. */
interface Held {
  /** The `version.serial` read up to. A message never changed has its own serial as its version. */
  version: string;
  /** The message's content, or `undefined` once its stream has ended. */
  content?: {
    /** The message as it stands, its `data` with every append applied. */
    message: Ably.InboundMessage;
    /** The JSON Pointer paths appended to so far: where the stream's text is. */
    grown: Set<string>;
  };
}

/**
 * The error for a message of the adapter's that the reader cannot read.
 * @param reason - What is wrong with it.
 * @param cause - The error that says why, when there is one.
 * @returns The error.
 */
const unreadable = (reason: string, cause?: Ably.ErrorInfo): Ably.ErrorInfo =>
  new Ably.ErrorInfo(`unable to read message; ${reason}`, ErrorCode.MessageDecodeFailed, 500, cause);

/**
 * Compare a message's data as held with a later whole delivery of it.
 * @param held - The data held.
 * @param next - The data delivered.
 * @param path - The JSON Pointer path of the two values.
 * @param appended - Receives the text each string gained, by its path.
 * @returns Whether the delivery only appends: every string it changes it extends, and nothing else differs.
 */
const onlyAppends = (held: unknown, next: unknown, path: string, appended: Map<string, string>): boolean => {
  if (typeof held === 'string' && typeof next === 'string') {
    if (!next.startsWith(held)) return false;
    if (next.length > held.length) appended.set(path, next.slice(held.length));
    return true;
  }
  if (Array.isArray(held) || Array.isArray(next)) {
    if (!Array.isArray(held) || !Array.isArray(next) || held.length !== next.length) return false;
    // CAST: `Array.isArray` narrows to `any[]`; the items are read as unknown.
    const items = next as unknown[];
    return held.every((item: unknown, index) => onlyAppends(item, items[index], `${path}/${String(index)}`, appended));
  }
  if (isRecord(held) && isRecord(next)) {
    const keys = Object.keys(held);
    return (
      keys.length === Object.keys(next).length &&
      keys.every(
        (key) =>
          key in next &&
          onlyAppends(held[key], next[key], `${path}/${key.replaceAll('~', '~0').replaceAll('/', '~1')}`, appended),
      )
    );
  }
  return held === next;
};

class DefaultEventReader<E> implements EventReader<E> {
  /** The messages held, by serial, the one read longest ago first. */
  private readonly _held = new Map<string, Held>();
  private readonly _messageName: string;
  private readonly _maxHeld: number;
  private readonly _logger: Logger;

  constructor(messageName: string, options: EventReaderOptions) {
    this._messageName = messageName;
    this._maxHeld = options.maxHeld ?? DEFAULT_MAX_HELD;
    this._logger = (options.logger ?? makeLogger({ logLevel: LogLevel.Silent })).withContext({
      component: 'EventReader',
    });
  }

  read(message: Ably.InboundMessage): EventDelivery<E> | undefined {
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
   * @returns The event and its message, or `undefined`.
   * @throws {Ably.ErrorInfo} `MessageDecodeFailed` when its `data` is not an object.
   */
  private _readWhole(message: Ably.InboundMessage): EventDelivery<E> | undefined {
    const data: unknown = message.data;
    if (!isRecord(data)) throw unreadable('its data is not an object');
    const { serial } = message;
    // Without a serial there is nothing to follow the message by, so it is
    // handed on as it stands.
    if (serial === undefined) return { event: this._asEvent(data), message };
    const version = message.version.serial ?? serial;
    const held = this._held.get(serial);
    // CAST: Ably types `extras` as `any`; `hasEnded` checks what it reads.
    const ended = hasEnded(message.extras as unknown);
    if (held === undefined) {
      this._holdWhole(serial, message, version, new Set(), ended);
      return { event: this._asEvent(data), message };
    }
    if (version <= held.version) return undefined;
    const { content } = held;
    if (content === undefined) {
      this._logger.warn('EventReader.read(); passing over an update to a stream that has ended', { serial });
      this._hold(serial, { version });
      return undefined;
    }
    const appended = new Map<string, string>();
    if (!onlyAppends(content.message.data, data, '', appended)) {
      this._logger.warn('EventReader.read(); an update changed more than the text a stream appends', { serial });
      this._holdWhole(serial, message, version, new Set(), ended);
      return undefined;
    }
    for (const path of appended.keys()) content.grown.add(path);
    this._holdWhole(serial, message, version, content.grown, ended);
    return this._delta(message, content.grown, appended);
  }

  /**
   * Hold a message delivered whole: its content while its stream may still
   * grow, and only its version once the message says the stream has ended.
   * @param serial - The message's serial.
   * @param message - The message.
   * @param version - The `version.serial` read up to.
   * @param grown - The paths its stream has appended to.
   * @param ended - Whether the message says its stream has ended.
   */
  private _holdWhole(
    serial: string,
    message: Ably.InboundMessage,
    version: string,
    grown: Set<string>,
    ended: boolean,
  ): void {
    if (ended) this._logger.debug('EventReader.read(); stream ended, letting go of its content', { serial });
    this._hold(serial, ended ? { version } : { version, content: { message, grown } });
  }

  /**
   * Read a patch to a message.
   * @param message - The `message.patch`.
   * @returns A delta event carrying the text the patch appends, with the message it patches, or `undefined` when it appends none or patches a message the reader does not hold.
   * @throws {Ably.ErrorInfo} `MessageDecodeFailed` when the patch does anything but append to a string the message holds.
   */
  private _readPatch(message: Ably.InboundMessage): EventDelivery<E> | undefined {
    const { serial } = message;
    const held = serial === undefined ? undefined : this._held.get(serial);
    if (serial === undefined || held === undefined) {
      this._logger.debug('EventReader.read(); passing over a patch to a message the reader does not hold', { serial });
      return undefined;
    }
    const version = message.version.serial;
    if (version === undefined) {
      this._logger.warn('EventReader.read(); passing over a patch with no version', { serial });
      return undefined;
    }
    if (version <= held.version) return undefined;
    const { content } = held;
    if (content === undefined) {
      this._logger.warn('EventReader.read(); passing over a patch to a stream that has ended', { serial });
      return undefined;
    }
    const refusal = `a patch to message ${serial} does not append to a string it holds`;
    const appended = new Map<string, string>();
    for (const operation of message.patches?.data ?? []) {
      // CAST: Ably types an operation's `data` as `any`; the check narrows it.
      const text = operation.data as unknown;
      const { path } = operation;
      if (operation.op !== 'append' || path === undefined || path === '' || typeof text !== 'string') {
        throw unreadable(refusal);
      }
      appended.set(path, (appended.get(path) ?? '') + text);
    }
    let patched: Ably.InboundMessage;
    try {
      patched = Ably.applyMessagePatch(content.message, message);
    } catch (error) {
      // CAST: `applyMessagePatch` throws an ErrorInfo for a patch it cannot apply.
      throw unreadable(refusal, error as Ably.ErrorInfo);
    }
    for (const path of appended.keys()) content.grown.add(path);
    this._hold(serial, { version, content: { message: patched, grown: content.grown } });
    return this._delta(patched, content.grown, appended);
  }

  /**
   * Hold a message as the one read most recently, letting go of the one read
   * longest ago when that takes the reader over its cap.
   * @param serial - The message's serial.
   * @param held - What to keep for it.
   */
  private _hold(serial: string, held: Held): void {
    this._held.delete(serial);
    this._held.set(serial, held);
    if (this._held.size <= this._maxHeld) return;
    const [oldest] = this._held.keys();
    if (oldest !== undefined) this._held.delete(oldest);
  }

  /**
   * The delta event for a delivery that appended to a message.
   * @param message - The message as it now stands.
   * @param grown - Every path the message's stream has appended to.
   * @param appended - The text this delivery added, by path.
   * @returns The message's event with each path the stream appends to holding only the text added, or `undefined` when none was.
   */
  private _delta(
    message: Ably.InboundMessage,
    grown: Set<string>,
    appended: Map<string, string>,
  ): EventDelivery<E> | undefined {
    if ([...appended.values()].join('') === '') return undefined;
    // The event is the message's data with each of those paths set to the
    // text added, which is a patch of `set` operations on the data alone.
    const sets = [...grown].map((path) => ({ op: 'set' as const, path, data: appended.get(path) ?? '' }));
    const event: unknown = Ably.applyMessagePatch(
      { data: message.data as unknown },
      { action: 'message.patch', patches: { data: sets } },
    ).data;
    // Every path appended to leads to a string, so the event is still the
    // object the message holds.
    return isRecord(event) ? { event: this._asEvent(event), message } : undefined;
  }

  /**
   * What a message of the adapter's carried, as an event.
   * @param data - The object the message held.
   * @returns The event.
   */
  private _asEvent(data: Record<string, unknown>): E {
    // CAST: wire trust boundary. The adapter publishes its events under this
    // message name, and the reader checks only that a message holds an
    // object: whoever reads the event decides what to make of its fields.
    return data as unknown as E;
  }
}

/**
 * Create a reader of the events an agent adapter wrote to a channel. Give it
 * every message the channel delivers, from a subscription and from history,
 * and it gives back the adapter's events: each event published whole as it
 * was, and a stream's deltas as delta events, however the channel delivered
 * their text.
 *
 * A reader follows one channel. It keeps the messages it has read, so use one
 * reader for as long as the channel is read, and a new one to read it again
 * from the start.
 * @param messageName - The name of the adapter's messages, such as a provider entry point's message name constant or an `EventFormat`'s `name`. Any other message is passed over.
 * @param options - See {@link EventReaderOptions}.
 * @returns The reader.
 */
export const createEventReader = <E>(messageName: string, options: EventReaderOptions = {}): EventReader<E> =>
  new DefaultEventReader<E>(messageName, options);
