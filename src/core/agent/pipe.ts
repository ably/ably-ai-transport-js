import * as Ably from '@ably/pubsub-core';

import { ErrorCode } from '../../errors.js';
import type { Logger } from '../../logger.js';
import { errorCause, errorMessage, settled } from '../../utils.js';
import type { PipeOptions, PipeResult, PipeSource } from './agent-adapter.js';
import type { MessageStreams } from './message-streams.js';

type PullResult<E> = { done: false; value: E } | { done: true; value?: E };

interface Puller<E> {
  read(): Promise<PullResult<E>>;
  release(): void;
}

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
      try {
        // Not awaited: the pipe is done with the source and does not wait for
        // its cleanup. A failed return() is logged as a warning.
        iterator.return?.().catch(warnReturnFailed);
      } catch (error) {
        warnReturnFailed(error);
      }
    },
  };
};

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

const EVENT_EXCERPT_LENGTH = 200;

const excerpt = (event: unknown): string => {
  let text: string;
  try {
    text = JSON.stringify(event);
  } catch {
    text = String(event);
  }
  return text.length > EVENT_EXCERPT_LENGTH ? `${text.slice(0, EVENT_EXCERPT_LENGTH)}…` : text;
};

const pipeFailed = (what: string, error: unknown): Ably.ErrorInfo =>
  new Ably.ErrorInfo(`unable to pipe; ${what}: ${errorMessage(error)}`, ErrorCode.PipeFailed, 500, errorCause(error));

const writeEach = async <E>(
  puller: Puller<E>,
  write: (event: E) => Promise<string | undefined>,
  signal: AbortSignal | undefined,
  logger: Logger,
): Promise<Ably.ErrorInfo | 'cancelled' | 'ended'> => {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- intentional infinite loop left by return
  while (true) {
    let pulled;
    try {
      pulled = await pullNext(puller, signal);
    } catch (error) {
      logger.error('AgentAdapter.pipe(); source failed', { error: errorMessage(error) });
      return pipeFailed('source failed', error);
    }
    if (pulled === 'cancelled') return 'cancelled';
    if (pulled.done) return 'ended';
    try {
      await write(pulled.value);
    } catch (error) {
      return pipeFailed(`write failed for event ${excerpt(pulled.value)}`, error);
    }
  }
};

/**
 * An adapter's `pipe`: write each event a source yields, then close the
 * adapter. The source is read one event at a time, the next once the last is
 * written, and the signal is read again before each.
 *
 * Every exit releases the source and then closes the adapter, which waits
 * until what was written is on the channel and repairs it: the source
 * ending, the source throwing, a write failing, and the signal. A stop writes
 * nothing more and ends no open stream, so a subscriber sees those streams
 * stay open. The pipe logs a source that fails, and the adapter logs a write
 * or a repair that does. A failure stays the pipe's error, whatever the close
 * after it does. Otherwise a failed repair is the pipe's error, cancelled or
 * not: the caller that cancelled knows it did, and what
 * it does not know is that the channel is missing text. A `ReadableStream`
 * is released, not cancelled: its producer keeps running until the caller
 * stops it.
 * @param source - The events to pipe.
 * @param write - The adapter's `write`.
 * @param out - The channel as the adapter writes to it, which the pipe closes.
 * @param options - The signal.
 * @returns The serial of the last publish, once the source has ended.
 * @throws {Ably.ErrorInfo} `OperationCancelled` when the signal fired; `PipeFailed` when the source, a write or a repair failed, with the failure as `cause`.
 */
export const pipe = async <E>(
  source: PipeSource<E>,
  write: (event: E) => Promise<string | undefined>,
  out: MessageStreams,
  options: PipeOptions = {},
): Promise<PipeResult> => {
  const { logger } = out;
  logger.trace('AgentAdapter.pipe();');
  const puller = toPuller(source, logger);
  const outcome = await writeEach(puller, write, options.signal, logger);
  puller.release();
  if (outcome instanceof Ably.ErrorInfo) {
    await settled(out.close());
    throw outcome;
  }
  try {
    await out.close();
  } catch (error) {
    throw pipeFailed('repair failed', error);
  }
  if (outcome === 'cancelled') {
    logger.debug('AgentAdapter.pipe(); cancelled by signal');
    throw new Ably.ErrorInfo('unable to pipe; cancelled by signal', ErrorCode.OperationCancelled, 400);
  }
  const { lastPublishSerial } = out;
  logger.debug('AgentAdapter.pipe(); finished', { lastPublishSerial });
  return { lastPublishSerial, serial: lastPublishSerial };
};
