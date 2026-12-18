/**
 * Event reader: turns what a channel delivers into the events an adapter
 * wrote.
 *
 * An adapter publishes each event as a message's `data`, and a stream of
 * deltas as one message: the first delta whole, then patches to it. A
 * subscriber therefore receives a stream's message three ways. A
 * `message.create` carries the first delta. A `message.patch` carries the
 * operations of one or more later deltas. A `message.update` carries the
 * whole message so far: the first delivery after an attach, a repair, or a
 * message read from history.
 *
 * The reader follows each message and leaves its events to the format it was
 * created with. For each delivery it gives the format's `read` the message as
 * it now stands and the patch operations that brought it there, and hands on
 * the event `read` returns. A patch's own operations are passed on as the
 * channel delivered them: a patch applies to the version the reader holds, so
 * they are a true account of the change. A whole update names no operations,
 * so the reader derives them by comparing it with the message it holds
 * (`./message-diff.ts`). The first delivery of a message is one `set` of the
 * whole of its `data`.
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
 * up to a cap, and lets go of the message read longest ago first. A delivery
 * the reader throws for is not held, so the reader stands as it did before
 * it, and a later delivery of the same version is read.
 */

import * as Ably from '@ably/pubsub-core';

import { ErrorCode } from '../../errors.js';
import { type Logger, LogLevel, makeLogger } from '../../logger.js';
import { errorCause, errorMessage } from '../../utils.js';
import type { ReadEvent } from '../format.js';
import { hasEnded } from '../stream-state.js';
import { diffMessage } from './message-diff.js';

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
  /** The event the format's `read` returned for the delivery. */
  event: E;
  /**
   * The event's message as it now stands: the delivery, and for a patch, the
   * message it patches with its headers and all its text so far.
   */
  message: Ably.InboundMessage;
}

/** Reads one channel's messages into a format's events, for live delivery and history together. */
export interface EventReader<E> {
  /**
   * Read one message the channel delivered, live or from history. Pass every
   * message in the order the channel delivers it.
   * @param message - The message.
   * @returns The event it carries with its message, or `undefined` when it carries none: a message under another name, a delivery already read, one that changes nothing in the message's `data`, one the format's `read` returns nothing for, a patch to a message the reader does not hold or to a stream that has ended, or a delete.
   * @throws {Ably.ErrorInfo} `MessageDecodeFailed` when a patch does not apply to the message the reader holds, with the Pub/Sub error as `cause`, or when the format's `read` throws. An `Ably.ErrorInfo` that `read` throws is thrown as it is. The reader holds nothing of a delivery it throws for.
   */
  read(message: Ably.InboundMessage): EventDelivery<E> | undefined;
}

/**
 * The part of an event format an event reader needs. A format with a `read`
 * is one, and so is a provider entry point's format.
 * @template E - The format's event union.
 */
export interface ReadableFormat<E> {
  /** The name of the format's messages. The reader passes over a message under any other name. */
  name: string;
  /** The format's code for one delivery. See {@link ReadEvent}. */
  read: ReadEvent<E>;
}

/** What the reader keeps for one message. */
interface Held {
  /** The `version.serial` read up to. A message never changed has its own serial as its version. */
  version: string;
  /** The message as it stands, with every patch applied, or `undefined` once its stream has ended. */
  message?: Ably.InboundMessage;
}

/**
 * The error for a message of the format's that the reader cannot read.
 * @param reason - What is wrong with it.
 * @param cause - The error that says why, when there is one.
 * @returns The error.
 */
const unreadable = (reason: string, cause?: Ably.ErrorInfo): Ably.ErrorInfo =>
  new Ably.ErrorInfo(`unable to read message; ${reason}`, ErrorCode.MessageDecodeFailed, 500, cause);

/**
 * A delivered operation as a format's `read` sees it. The channel delivers a
 * `set` of a value that is not a string as JSON text with an `encoding` of
 * `json`, and a derived operation carries the value, so the text is parsed
 * and both carry a value.
 * @param operation - The operation, from a patch the Pub/Sub SDK has applied.
 * @returns The operation, its JSON text parsed.
 */
const decoded = (operation: Ably.MessagePatchDataOperation): Ably.MessagePatchDataOperation => {
  // CAST: Ably types an operation's `data` as `any`; the check narrows it.
  const text = operation.data as unknown;
  if (operation.encoding !== 'json' || typeof text !== 'string') return operation;
  const { op, path } = operation;
  // CAST: `JSON.parse` returns `any`. The SDK parsed the same text to apply the patch, so it is valid JSON.
  const data = JSON.parse(text) as unknown;
  return path === undefined ? { op, data } : { op, path, data };
};

class DefaultEventReader<E> implements EventReader<E> {
  /** The messages held, by serial, the one read longest ago first. */
  private readonly _held = new Map<string, Held>();
  private readonly _format: ReadableFormat<E>;
  private readonly _maxHeld: number;
  private readonly _logger: Logger;

  constructor(format: ReadableFormat<E>, options: EventReaderOptions) {
    this._format = format;
    this._maxHeld = options.maxHeld ?? DEFAULT_MAX_HELD;
    this._logger = (options.logger ?? makeLogger({ logLevel: LogLevel.Silent })).withContext({
      component: 'EventReader',
    });
  }

  read(message: Ably.InboundMessage): EventDelivery<E> | undefined {
    if (message.name !== this._format.name) return undefined;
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
   */
  private _readWhole(message: Ably.InboundMessage): EventDelivery<E> | undefined {
    // CAST: Ably types a message's `data` as `any`; the format's `read` decides what it holds.
    const data = message.data as unknown;
    const whole: Ably.MessagePatchDataOperation[] = [{ op: 'set', data }];
    const { serial } = message;
    // Without a serial there is nothing to follow the message by, so each
    // delivery of it is read as its first.
    if (serial === undefined) return this._event(message, whole);
    const version = message.version.serial ?? serial;
    const held = this._held.get(serial);
    if (held !== undefined && version <= held.version) return undefined;
    if (held !== undefined && held.message === undefined) {
      this._logger.warn('EventReader.read(); passing over an update to a stream that has ended', { serial });
      this._hold(serial, { version });
      return undefined;
    }
    const read = this._event(message, held?.message === undefined ? whole : diffMessage(held.message.data, data));
    // CAST: Ably types `extras` as `any`; `hasEnded` checks what it reads.
    if (hasEnded(message.extras as unknown)) {
      this._logger.debug('EventReader.read(); stream ended, letting go of its content', { serial });
      this._hold(serial, { version });
    } else {
      this._hold(serial, { version, message });
    }
    return read;
  }

  /**
   * Read a patch to a message.
   * @param message - The `message.patch`.
   * @returns The event for the patch's operations, with the message it patches as it now stands, or `undefined` when it patches a message the reader does not hold.
   * @throws {Ably.ErrorInfo} `MessageDecodeFailed` when the patch does not apply to the message held.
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
    if (held.message === undefined) {
      this._logger.warn('EventReader.read(); passing over a patch to a stream that has ended', { serial });
      return undefined;
    }
    let patched: Ably.InboundMessage;
    try {
      patched = Ably.applyMessagePatch(held.message, message);
    } catch (error) {
      this._logger.error('EventReader.read(); a patch does not apply to the message held', {
        serial,
        error: errorMessage(error),
      });
      throw unreadable(`a patch to message ${serial} does not apply to it`, errorCause(error));
    }
    const read = this._event(
      patched,
      (message.patches?.data ?? []).map((operation) => decoded(operation)),
    );
    this._hold(serial, { version, message: patched });
    return read;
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
   * The event the format reads from a delivery.
   * @param message - The message as it now stands.
   * @param operations - The operations that brought it there.
   * @returns The event with its message, or `undefined` when the delivery changed nothing in the message's `data` or the format's `read` returns nothing for it.
   * @throws {Ably.ErrorInfo} The `Ably.ErrorInfo` the format's `read` threw, or `MessageDecodeFailed` when it threw anything else.
   */
  private _event(
    message: Ably.InboundMessage,
    operations: Ably.MessagePatchDataOperation[],
  ): EventDelivery<E> | undefined {
    if (operations.length === 0) return undefined;
    let event: E | undefined;
    try {
      event = this._format.read({ message, operations });
    } catch (error) {
      this._logger.error("EventReader.read(); the format's read threw", {
        serial: message.serial,
        error: errorMessage(error),
      });
      throw error instanceof Ably.ErrorInfo ? error : unreadable(`the format's read threw: ${errorMessage(error)}`);
    }
    return event === undefined ? undefined : { event, message };
  }
}

/**
 * Create a reader of the events an agent adapter wrote to a channel. Give it
 * every message the channel delivers, from a subscription and from history,
 * and it gives back the format's events: each event published whole as it
 * was, and a stream's deltas as the format's `read` makes them, however the
 * channel delivered their text.
 *
 * A reader follows one channel. It keeps the messages it has read, so use one
 * reader for as long as the channel is read, and a new one to read it again
 * from the start.
 *
 * ```ts
 * const reader = createEventReader(myFormat);
 * await channel.subscribe((message) => {
 *   const read = reader.read(message);
 *   if (read !== undefined) handle(read.event);
 * });
 * ```
 * @template E - The format's event union.
 * @param format - The name of the adapter's messages and the format's `read`: a provider entry point's format, or an application's own `EventFormat` with a `read`.
 * @param options - See {@link EventReaderOptions}.
 * @returns The reader.
 * @throws {Ably.ErrorInfo} `InvalidArgument` when the format has no name or no `read` function.
 */
export const createEventReader = <E>(format: ReadableFormat<E>, options: EventReaderOptions = {}): EventReader<E> => {
  // CAST: the format comes from the application, which may not be typed, so each field is checked.
  const { name, read } = format as { name?: unknown; read?: unknown };
  if (typeof name !== 'string' || name === '') {
    throw new Ably.ErrorInfo('unable to create event reader; the format needs a name', ErrorCode.InvalidArgument, 400);
  }
  if (typeof read !== 'function') {
    throw new Ably.ErrorInfo(
      'unable to create event reader; the format needs a read function',
      ErrorCode.InvalidArgument,
      400,
    );
  }
  return new DefaultEventReader<E>(format, options);
};
