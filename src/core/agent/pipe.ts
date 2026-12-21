/**
 * The pipe drivers: read a source of events and write each one through the message streams they are handed,
 * which they close when they stop. A pipe is
 * therefore a loop over one writer's writes: `pipeEach` hands each event back as
 * it is written, and `pipeStream` is `pipeEach` run to its end. What a driver
 * adds is the source (pulling it, racing each pull against the
 * signal, releasing it) and how a pipe ends.
 *
 * `pipeStream` resolves when its source ends, with the serial of its last
 * publish, and rejects otherwise: `OperationCancelled` when the signal fires, and
 * `PipeFailed` when the source throws, a
 * write fails, or a repair fails. A failed append does not end the
 * pipe: the message stream repairs it when the stream ends, and a failed repair is what
 * rejects. On every exit, cancel included, the source is released and the
 * message streams closed before the pipe settles, so a provider's generator can clean
 * up.
 */

import * as Ably from '@ably/pubsub-core';

import { ErrorCode } from '../../errors.js';
import type { Logger } from '../../logger.js';
import { errorCause, errorMessage } from '../../utils.js';
import type { WriteEvent } from '../format.js';
import type { PipeResult, PipeSource, WrittenEvent } from './agent-adapter.js';
import { makeWrite, type MessageStreams } from './message-streams.js';

/** One pull from a normalized source: an event, or the terminal marker. */
type PullResult<E> = { done: false; value: E } | { done: true; value?: E };

/** A minimal pull-reader over either source shape. */
interface Puller<E> {
  read(): Promise<PullResult<E>>;
  release(): void;
}

/**
 * Normalize a source to a pull-reader. A `ReadableStream` is read through its
 * reader; any other source is driven through its async iterator, whose
 * `return()` is called on release for best-effort upstream teardown. A
 * `return()` that throws or rejects is logged at warn, never surfaced.
 * @param source - The stream or async-iterable to consume.
 * @param logger - Logger for the teardown warning.
 * @returns A pull-reader that yields events and tears the source down on release.
 */
const toPuller = <E>(source: PipeSource<E>, logger: Logger): Puller<E> => {
  if ('getReader' in source) {
    const reader = source.getReader();
    return {
      read: reader.read.bind(reader),
      release: () => {
        reader.releaseLock();
      },
    };
  }
  const iterator = source[Symbol.asyncIterator]();
  const warnReturnFailed = (error: unknown): void => {
    logger.warn('AgentAdapter.pipe(); source return() failed', { error: errorMessage(error) });
  };
  return {
    read: async () => {
      const result = await iterator.next();
      return result.done ? { done: true } : { done: false, value: result.value };
    },
    release: () => {
      // Best-effort teardown. The pipe has settled its outcome before this
      // runs, so a source whose return() fails is logged here and never
      // becomes the pipe's rejection; the .catch is where that failure surfaces.
      try {
        iterator.return?.().catch(warnReturnFailed);
      } catch (error) {
        warnReturnFailed(error);
      }
    },
  };
};

/** How much of a failing event the error message quotes. */
const EVENT_EXCERPT_LENGTH = 200;

/**
 * A short JSON rendering of an event for an error message.
 * @param event - The event.
 * @returns The excerpt.
 */
const excerpt = (event: unknown): string => {
  let text: string;
  try {
    text = JSON.stringify(event);
  } catch {
    text = String(event);
  }
  return text.length > EVENT_EXCERPT_LENGTH ? `${text.slice(0, EVENT_EXCERPT_LENGTH)}…` : text;
};

/**
 * The error for a pipe that could not finish: `PipeFailed`, with the failure
 * as `cause`.
 * @param what - The step that failed.
 * @param error - The failure.
 * @param event - The event being written, quoted in the message.
 * @returns The error.
 */
const pipeFailed = (what: string, error: unknown, event?: unknown): Ably.ErrorInfo =>
  new Ably.ErrorInfo(
    event === undefined
      ? `unable to pipe; ${what}: ${errorMessage(error)}`
      : `unable to pipe; ${what} for event ${excerpt(event)}: ${errorMessage(error)}`,
    ErrorCode.PipeFailed,
    500,
    errorCause(error),
  );

const cancelledError = (): Ably.ErrorInfo =>
  new Ably.ErrorInfo('unable to pipe; cancelled by signal', ErrorCode.OperationCancelled, 400);

/**
 * Pull the next event, or report that the signal fired first. A signal that
 * has already fired wins before the read, so a cancelled pipe writes nothing
 * more even when the source has an event ready. With no signal there is
 * nothing to race. With one, each pull races a promise of its own and removes
 * its listener once the race settles, so nothing outlives the pull: a promise
 * shared across pulls would gain a reaction per pull and, while the signal
 * never fires, hold every pulled event until the pipe ends.
 * @param puller - The source.
 * @param signal - The pipe's signal.
 * @returns The pull, or `'cancelled'`.
 */
const pullNext = async <E>(
  puller: Puller<E>,
  signal: AbortSignal | undefined,
): Promise<PullResult<E> | 'cancelled'> => {
  if (signal === undefined) return puller.read();
  if (signal.aborted) return 'cancelled';
  let onAbort: (() => void) | undefined;
  const cancelled = new Promise<'cancelled'>((resolve) => {
    onAbort = () => {
      resolve('cancelled');
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([puller.read(), cancelled]);
  } finally {
    if (onAbort !== undefined) signal.removeEventListener('abort', onAbort);
  }
};

/**
 * Pipe a source of events through message streams of its own, handing each event back
 * once it is written. The source is read only when the consumer asks for the
 * next event, so the loop body sets the pace, and
 * the signal is read again before each event.
 *
 * A publish is yielded once acked; an append to an open stream is yielded at
 * once, before its ack. A failed append is not reported where it was
 * yielded: the message stream repairs it before the event that ends its stream, and
 * a failed repair throws from that event, which is never yielded.
 *
 * Every exit releases the source and then closes the message streams, which waits until what was written is on the channel and repairs
 * it: the source ending, the pipe failing (the
 * source throws, a write fails), the signal, and
 * a `break`, a `return` or a throw in the loop body. A stop writes no further
 * event, and a stream still open is given up: its message is set `aborted`,
 * so a subscriber knows no more text is coming. The pipe logs a source that fails, and the message streams log a write or a repair that does.
 * A failure stays the pipe's error, whatever the close after it does.
 * Otherwise a failed repair is thrown, cancelled or not: the caller
 * that cancelled knows it did, and what it does not know is that the channel
 * is missing text. The signal throws `OperationCancelled` once the close is
 * done. After a `break` or a `return` a failed repair is thrown from the
 * loop's exit; after a throw in the loop body JavaScript keeps the body's
 * error. A `ReadableStream` is
 * released, not cancelled: its producer keeps running until the caller stops
 * it.
 * @param source - The events to pipe.
 * @param write - The provider's own code for one event.
 * @param streams - This pipe's message streams, which the pipe closes.
 * @param signal - Fires to cancel the pipe.
 * @yields {WrittenEvent<E>} Each event with the serial of the message it landed on.
 * @throws {Ably.ErrorInfo} `OperationCancelled` when the signal fired; `PipeFailed` when the source, a write or a repair failed, with the failure as `cause`.
 */
export async function* pipeEach<E>(
  source: PipeSource<E>,
  write: WriteEvent<E>,
  streams: MessageStreams,
  signal?: AbortSignal,
): AsyncGenerator<WrittenEvent<E>, void, undefined> {
  const { logger } = streams;
  const puller = toPuller(source, logger);
  let failure: Ably.ErrorInfo | undefined;
  let cancelled = false;
  try {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- intentional infinite loop broken by break
    while (true) {
      let pulled;
      try {
        pulled = await pullNext(puller, signal);
      } catch (error) {
        logger.error('AgentAdapter.pipe(); source failed', { error: errorMessage(error) });
        failure = pipeFailed('source failed', error);
        break;
      }
      if (pulled === 'cancelled') {
        logger.debug('AgentAdapter.pipe(); cancelled by signal');
        cancelled = true;
        break;
      }
      if (pulled.done) break;
      let serial: string | undefined;
      try {
        serial = await makeWrite(write, streams, pulled.value, 'pipe', logger);
      } catch (error) {
        failure = pipeFailed('write failed', error, pulled.value);
        break;
      }
      yield { event: pulled.value, serial };
    }
  } finally {
    puller.release();
    try {
      await streams.closeAborting();
    } catch (error) {
      // A failure the pipe already has stays its error: a write that stopped
      // the message streams rejects this close with the same failure, and a
      // repair that fails after a source failure is logged where it is met.
      // Otherwise the repair failure is thrown, cancelled or not.
      // eslint-disable-next-line no-unsafe-finally -- the repair failure is the pipe's error on every exit that has no earlier one
      if (failure === undefined) throw pipeFailed('repair failed', error);
    }
  }
  if (failure !== undefined) throw failure;
  if (cancelled) throw cancelledError();
  logger.debug('AgentAdapter.pipe(); finished');
}

/**
 * Pipe a source of events through message streams of its own, unattended:
 * {@link pipeEach} run to its end.
 * @param source - The events to pipe.
 * @param write - The provider's own code for one event.
 * @param streams - This pipe's message streams, which the pipe closes.
 * @param signal - Fires to cancel the pipe.
 * @returns The serial of the last publish, once the source has ended.
 * @throws {Ably.ErrorInfo} As {@link pipeEach}.
 */
export const pipeStream = async <E>(
  source: PipeSource<E>,
  write: WriteEvent<E>,
  streams: MessageStreams,
  signal?: AbortSignal,
): Promise<PipeResult> => {
  const piped = pipeEach(source, write, streams, signal);
  // Stepped by hand since the events are not needed. The first step runs
  // before this function first awaits, so a stream source is locked at once.
  let step = await piped.next();
  while (!step.done) step = await piped.next();
  const { lastPublishSerial } = streams;
  streams.logger.debug('AgentAdapter.pipe(); finished', { lastPublishSerial });
  return { lastPublishSerial, serial: lastPublishSerial };
};
