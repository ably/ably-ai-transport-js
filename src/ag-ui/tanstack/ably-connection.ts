/**
 * The TanStack AI connection: the developer's own TanStack AI connection,
 * with each run read from the thread's Ably channel instead of the HTTP
 * response.
 *
 * `fetchServerSentEvents()` and TanStack AI's other HTTP connections read a
 * run's events from the response to the request that sent it, so a run
 * reaches only the tab that sent it, and only while the request is open. This
 * connection sends the same request through the developer's connection, and
 * reads every run from the channel the developer's server pipes it onto with
 * `agUiAdapter`. It builds no messages: TanStack AI's `ChatClient` applies the
 * chunks.
 */

import * as Ably from '@ably/pubsub-core';
import type * as TanStack from '@tanstack/ai-client';

import { isRecord } from '../../core/wire.js';
import { ErrorCode } from '../../errors.js';
import { type Logger, LogLevel, makeLogger } from '../../logger.js';
import { errorMessage } from '../../utils.js';
import { cancelledError, RunSubscription, type StreamChunk } from './run-subscription.js';

/** TanStack AI's `joinRun()`, as a connection has it. */
type JoinRun = NonNullable<TanStack.SubscribeConnectionAdapter['joinRun']>;

/** Options for {@link createAblyConnection}. */
export interface AblyConnectionOptions {
  /**
   * The thread's channel, from the application's Pub/Sub client: the channel
   * the developer's server pipes the thread's runs onto with `agUiAdapter`.
   * The connection reads every run from it, so create a connection for each
   * thread.
   *
   * `subscribe()` attaches the channel if it isn't attached, and leaves it
   * attached when it ends: detach it when the application is done with the
   * thread, such as when the tab stops showing it.
   */
  channel: Ably.RealtimeChannel;
  /**
   * The developer's TanStack AI connection, such as
   * `fetchServerSentEvents('/api/chat', { cancelUrl })`. `send()` sends each
   * run's request through its `connect()`, so the request is the one it
   * sends over HTTP. `hydrate()` and `cancelRun()` are its own, and so is
   * `joinRun()` unless the `joinRun` option is given.
   */
  connection: TanStack.ConnectConnectionAdapter;
  /**
   * The `joinRun()` that `ChatClient` calls to show a run in progress, such
   * as on a reload, with TanStack AI's type for it. It returns the run's
   * events from the run's `RUN_STARTED`. The connection calls it as it is,
   * and leaves the run it returns out of `subscribe()`. When omitted, the
   * connection's `joinRun()` is `connection`'s, which reads the run from the
   * developer's server, and the connection has none when `connection` has
   * none.
   */
  joinRun?: JoinRun;
  /** Logger for diagnostics, such as a subscription that lost the channel. Silent when omitted. */
  logger?: Logger;
}

/**
 * The error `send()` rejects with when `ChatClient` aborts the run before the
 * channel attached.
 * @returns The error.
 */
const abortedError = (): Ably.ErrorInfo => cancelledError('send the run', 'it was aborted before the channel attached');

/**
 * Check the options at the boundary, as they come from the developer.
 * @param options - The options.
 * @throws {Ably.ErrorInfo} `InvalidArgument` when `channel` is not a channel, `connection` has no `connect()`, or `joinRun` is not a function.
 */
const checkOptions = (options: AblyConnectionOptions): void => {
  const { channel, connection, joinRun }: { channel: unknown; connection: unknown; joinRun?: unknown } = options;
  let reason: string | undefined;
  if (!isRecord(channel) || typeof channel.subscribe !== 'function') {
    reason = "channel must be the thread's Ably channel";
  } else if (!isRecord(connection) || typeof connection.connect !== 'function') {
    reason = 'connection must be a TanStack AI connection with connect(), such as fetchServerSentEvents()';
  } else if (joinRun !== undefined && typeof joinRun !== 'function') {
    reason = 'joinRun must be a function';
  }
  if (reason !== undefined) {
    throw new Ably.ErrorInfo(`unable to create the connection; ${reason}`, ErrorCode.InvalidArgument, 400);
  }
};

/**
 * What a connection keeps across its calls: its open subscriptions, and the
 * runs it leaves out of them.
 */
class ConnectionReads {
  private readonly _channel: Ably.RealtimeChannel;
  private readonly _logger: Logger;
  /**
   * The runs the connection's subscriptions pass over: each run a `joinRun()`
   * returned any of, and each run `ChatClient` aborted in this tab.
   */
  private readonly _leftOut = new Set<string>();
  /** The open subscriptions, oldest first. */
  private readonly _subscriptions = new Set<RunSubscription>();

  /**
   * @param channel - The thread's channel.
   * @param logger - The connection's logger.
   */
  constructor(channel: Ably.RealtimeChannel, logger: Logger) {
    this._channel = channel;
    this._logger = logger;
  }

  /**
   * Open a subscription, which reads until `signal` aborts.
   * @param signal - `ChatClient`'s signal for the subscription.
   * @returns The subscription's chunks.
   */
  subscribe(signal: AbortSignal | undefined): AsyncIterable<StreamChunk> {
    const subscription = new RunSubscription({
      channel: this._channel,
      logger: this._logger,
      signal,
      isLeftOut: (runId) => this._leftOut.has(runId),
      onEnd: (ended) => {
        this._subscriptions.delete(ended);
      },
    });
    if (!subscription.ended) this._subscriptions.add(subscription);
    return subscription.read();
  }

  /**
   * Wait until the newest open subscription has attached the channel, so the
   * run a request starts cannot miss its first events.
   * @param signal - The run's signal.
   * @throws {Ably.ErrorInfo} `OperationCancelled`, named `AbortError`, when `signal` aborts first, or the subscription's failure to attach.
   */
  async whenAttached(signal: AbortSignal | undefined): Promise<void> {
    const subscription = [...this._subscriptions].at(-1);
    if (subscription === undefined) {
      this._logger.debug('AblyConnection.send(); no subscribe() is open, so nothing in this tab reads the run');
      return;
    }
    if (signal === undefined) {
      await subscription.attached;
      return;
    }
    if (signal.aborted) throw abortedError();
    let removeAbortListener: (() => void) | undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
      const onAbort = (): void => {
        reject(abortedError());
      };
      signal.addEventListener('abort', onAbort, { once: true });
      removeAbortListener = () => {
        signal.removeEventListener('abort', onAbort);
      };
    });
    try {
      await Promise.race([subscription.attached, aborted]);
    } finally {
      removeAbortListener?.();
    }
  }

  /**
   * Leave a run out of the subscriptions once `ChatClient` aborts it, as
   * `stop()` does, so the rest of the run stops reaching this tab as an
   * aborted response would.
   * @param runId - The run's `runId`.
   * @param signal - The run's signal.
   */
  leaveOutWhenAborted(runId: string, signal: AbortSignal | undefined): void {
    if (signal === undefined) return;
    const leaveOut = (): void => {
      this._logger.debug(
        'AblyConnection.send(); ChatClient aborted the run, so subscribe() leaves out the rest of it',
        {
          runId,
        },
      );
      this._leftOut.add(runId);
    };
    if (signal.aborted) leaveOut();
    else signal.addEventListener('abort', leaveOut, { once: true });
  }

  /**
   * Return a run through a `joinRun()`, leaving the run out of the
   * subscriptions from the call on, so `ChatClient` applies each chunk once.
   * A join that ends before it returned any of the run, as one `ChatClient`
   * gave up on, leaves the run to the subscriptions again.
   * @param join - The `joinRun()` to call.
   * @param runId - The run's `runId`.
   * @param signal - `ChatClient`'s signal for the join.
   * @param config - `ChatClient`'s chat config.
   * @returns The run's chunks, as `join` returns them.
   */
  join(
    join: JoinRun,
    runId: string,
    signal?: AbortSignal,
    config?: TanStack.ChatRunConfig,
  ): AsyncIterable<StreamChunk> {
    this._leftOut.add(runId);
    return this._readJoin(join, runId, signal, config);
  }

  /**
   * Read a join through to its end, noting whether it returned any of the run.
   * @param join - The `joinRun()` to call.
   * @param runId - The run's `runId`.
   * @param signal - `ChatClient`'s signal for the join.
   * @param config - `ChatClient`'s chat config.
   * @yields {StreamChunk} Each chunk `join` returns.
   */
  private async *_readJoin(
    join: JoinRun,
    runId: string,
    signal: AbortSignal | undefined,
    config: TanStack.ChatRunConfig | undefined,
  ): AsyncGenerator<StreamChunk> {
    let returned = false;
    try {
      for await (const chunk of join(runId, signal, config)) {
        returned = true;
        yield chunk;
      }
    } finally {
      if (!returned) {
        this._logger.debug(
          'AblyConnection.joinRun(); the join returned none of the run, so subscribe() may return it',
          {
            runId,
          },
        );
        this._leftOut.delete(runId);
      }
    }
  }
}

/**
 * Create a TanStack AI connection whose runs arrive over the thread's Ably
 * channel, for the `connection` option of `useChat` or `ChatClient`.
 *
 * It is a TanStack AI `SubscribeConnectionAdapter`, so `ChatClient` reads every
 * run through `subscribe()` and sends a run with `send()`:
 *
 * - `subscribe()` subscribes a listener of its own, and attaches the thread's
 *   channel if it isn't attached. It returns each run that starts on the
 *   channel while it reads, from the run's `RUN_STARTED` up to the next run's
 *   `RUN_STARTED`. It passes over the rest of a run that started before it
 *   read the channel, which `ChatClient` shows through `joinRun()`; a run the
 *   connection's `joinRun()` returns; and the rest of a run that `ChatClient`
 *   aborted in this tab. The channel stays attached when the subscription
 *   ends. A subscription reads on when the application detaches the channel
 *   and attaches it again, from the next `RUN_STARTED` after the attach, so
 *   a run that starts while the channel is detached is missed.
 * - `send()` waits until the channel is attached, so the run's first events
 *   cannot be missed however fast the server publishes them, then sends the
 *   request through `connection.connect()`. It reads the response to its end
 *   without using it, so the request stays open as long as the server holds
 *   it.
 * - `joinRun()` is the `joinRun` option, or `connection`'s when the option is
 *   omitted, and the connection has none when neither is given. From the
 *   call on, `subscribe()` passes over the run it returns, unless it ends
 *   before returning any of the run.
 * - `hydrate()` and `cancelRun()` are `connection`'s, and the connection has
 *   them only when `connection` does. So `stop()` sends the cancel request
 *   the developer's connection sends, such as the `POST` to `cancelUrl`, and
 *   the rest of the run stops reaching this tab, as when the run's response
 *   is aborted.
 *
 * The developer's server pipes each run's events onto the thread's channel
 * with `agUiAdapter`. Nothing on the wire beyond the events says which run an
 * event belongs to, so the server:
 *
 * - publishes a thread's runs one at a time: a run's `RUN_STARTED` goes out
 *   only after the previous run's last `RUN_FINISHED` or its `RUN_ERROR`;
 * - ends every run with `RUN_FINISHED` or `RUN_ERROR`, a run it cancels
 *   included, since `chat()` returns no end event for a run it aborts;
 * - answers the request with a 2xx response that `connection` reads to its
 *   end, such as `200` with an empty `text/event-stream` body for
 *   `fetchServerSentEvents()`.
 *
 * `subscribe()` fails:
 *
 * - with `SessionContinuityNotGuaranteed` when the channel becomes SUSPENDED
 *   or FAILED, or attaches again without resuming when the application did
 *   not detach it, since a run may have missed events;
 * - with the failure's own code when the channel refuses the attach, or is
 *   FAILED, which ably-js subscribes on only once the application has
 *   attached it again;
 * - with `MessageDecodeFailed` when a message of a run it returns cannot be
 *   decoded.
 *
 * A subscription ends without an error when the channel becomes DETACHED
 * with no detach before it, as when the page closes its Ably client.
 *
 * `send()` rejects with what `connection.connect()` throws, with the failure
 * of the attach it waits for, or with `OperationCancelled`, named
 * `AbortError`, when `ChatClient` aborts the run before the channel attached.
 * @param options - See {@link AblyConnectionOptions}.
 * @returns The connection.
 * @throws {Ably.ErrorInfo} `InvalidArgument` when `channel` is not a channel, `connection` has no `connect()`, or `joinRun` is not a function.
 */
export const createAblyConnection = (options: AblyConnectionOptions): TanStack.SubscribeConnectionAdapter => {
  checkOptions(options);
  const { channel, connection: sending } = options;
  const logger = (options.logger ?? makeLogger({ logLevel: LogLevel.Silent })).withContext({
    component: 'AblyConnection',
    channel: channel.name,
  });
  const reads = new ConnectionReads(channel, logger);
  const connection: TanStack.SubscribeConnectionAdapter = {
    subscribe: (abortSignal) => {
      logger.trace('AblyConnection.subscribe();');
      return reads.subscribe(abortSignal);
    },
    send: async (messages, data, abortSignal, runContext) => {
      const { runId } = runContext;
      logger.trace('AblyConnection.send();', { runId });
      reads.leaveOutWhenAborted(runId, abortSignal);
      await reads.whenAttached(abortSignal);
      logger.debug('AblyConnection.send(); the channel is attached, so the request goes out', { runId });
      try {
        // The run's chunks arrive through subscribe(), so the response's
        // are read and not used.
        const response = sending.connect(messages, data, abortSignal, runContext)[Symbol.asyncIterator]();
        for (;;) {
          const read = await response.next();
          if (read.done === true) break;
        }
      } catch (error) {
        if (abortSignal?.aborted !== true) {
          logger.error('AblyConnection.send(); the request failed', { runId, error: errorMessage(error) });
        }
        throw error;
      }
      logger.debug('AblyConnection.send(); the response ended', { runId });
    },
  };
  const join = options.joinRun ?? sending.joinRun?.bind(sending);
  if (join !== undefined) {
    connection.joinRun = (runId, abortSignal, config) => {
      logger.trace('AblyConnection.joinRun();', { runId });
      return reads.join(join, runId, abortSignal, config);
    };
  }
  const hydrate = sending.hydrate?.bind(sending);
  if (hydrate !== undefined) connection.hydrate = hydrate;
  const cancelRun = sending.cancelRun?.bind(sending);
  if (cancelRun !== undefined) connection.cancelRun = cancelRun;
  return connection;
};
