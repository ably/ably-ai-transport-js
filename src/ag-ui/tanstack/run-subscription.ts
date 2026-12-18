/**
 * One `subscribe()` of the TanStack AI connection: the runs that start on the
 * thread's channel while it reads, as TanStack AI's chunks.
 *
 * A subscription subscribes a listener of its own, attaches the channel if
 * nothing has, and decodes what the channel delivers through a decoder of its
 * own. It hands on each run from the run's `RUN_STARTED` up to the next
 * `RUN_STARTED`, and passes over what arrives before the first `RUN_STARTED`
 * it reads: the rest of a run that started before the subscription read the
 * channel. `ChatClient` shows such a run through `joinRun()`. The connection
 * names the other runs a subscription passes over: a run its `joinRun()`
 * returns, and a run this tab stopped.
 *
 * Ending a subscription unsubscribes it, and leaves the channel attached: the
 * application owns the channel, and detaches it when it is done with the
 * thread. A subscription reads on when the application detaches the channel
 * and attaches it again, as a `joinRun()` that reads the channel's history
 * does. It passes over everything up to the next `RUN_STARTED` after the
 * attach, since the messages published while the channel was detached never
 * arrive.
 */

import * as Ably from '@ably/pubsub-core';
import type * as AGUI from '@ag-ui/core';
import type * as TanStack from '@tanstack/ai-client';

import type { Decoder } from '../../core/decoder/index.js';
import { ErrorCode } from '../../errors.js';
import type { Logger } from '../../logger.js';
import { wrapReadError } from '../../utils.js';
import { continuityLost, nextStateChange } from '../client/channel-read.js';
import { agUiDecoder } from '../decoder.js';

/**
 * An event of a run, as TanStack AI's connections carry it: TanStack AI's
 * `StreamChunk`, which follows AG-UI.
 */
export type StreamChunk =
  ReturnType<TanStack.SubscribeConnectionAdapter['subscribe']> extends AsyncIterable<infer Chunk> ? Chunk : never;

/** Options for {@link RunSubscription}. */
export interface RunSubscriptionOptions {
  /** The thread's channel. */
  channel: Ably.RealtimeChannel;
  /** The connection's logger. */
  logger: Logger;
  /** `ChatClient`'s signal: the subscription ends when it aborts. */
  signal: AbortSignal | undefined;
  /**
   * Whether the connection leaves a run out of its subscriptions.
   * @param runId - The run's `runId`.
   * @returns True for a run the connection's `joinRun()` returns, and for a run this tab stopped.
   */
  isLeftOut: (runId: string) => boolean;
  /**
   * Called once when the subscription ends, however it ends, to observe.
   * @param subscription - The subscription that ended.
   */
  onEnd: (subscription: RunSubscription) => void;
}

/** The run a subscription is reading: the one the last `RUN_STARTED` began. */
interface CurrentRun {
  /** The run's `runId`. */
  runId: string;
  /** Whether the subscription passes over the rest of the run. */
  leftOut: boolean;
}

/**
 * A chunk's type as the plain string it is on the wire. TanStack AI types it
 * with AG-UI's `EventType` enum, and this entry point loads no AG-UI values,
 * so the subscription compares strings rather than `EventType` members.
 * @param chunk - The chunk.
 * @returns Its type.
 */
const typeOf = (chunk: StreamChunk): `${StreamChunk['type']}` => chunk.type;

/**
 * The run a chunk starts.
 * @param chunk - The chunk.
 * @returns The `runId` of a `RUN_STARTED`, or `undefined` for any other chunk.
 */
const runStartedBy = (chunk: StreamChunk): string | undefined =>
  typeOf(chunk) === 'RUN_STARTED' && 'runId' in chunk ? chunk.runId : undefined;

/**
 * The error a wait for the channel ends with when it is cancelled:
 * `OperationCancelled`, named `AbortError` as an aborted fetch is, so
 * `ChatClient` takes it as a stop rather than a failure.
 * @param operation - What was cancelled, for the message.
 * @param reason - Why it was cancelled.
 * @returns The error.
 */
export const cancelledError = (operation: string, reason: string): Ably.ErrorInfo => {
  const error = new Ably.ErrorInfo(`unable to ${operation}; ${reason}`, ErrorCode.OperationCancelled, 400);
  error.name = 'AbortError';
  return error;
};

/**
 * The error a wait for the attach ends with when the subscription ends first.
 * @returns The error.
 */
const endedBeforeAttach = (): Ably.ErrorInfo =>
  cancelledError('read the channel', 'the subscription ended before the channel attached');

/** One `subscribe()`, from `ChatClient`'s call until it ends. */
export class RunSubscription {
  private readonly _channel: Ably.RealtimeChannel;
  private readonly _logger: Logger;
  private readonly _signal: AbortSignal | undefined;
  private readonly _isLeftOut: (runId: string) => boolean;
  private readonly _onEnd: (subscription: RunSubscription) => void;
  /** Chunks handed on and not read yet. */
  private readonly _chunks: StreamChunk[] = [];
  /** Settles once the channel is attached with the subscription's listener on it. */
  private readonly _attached: Promise<void>;
  /** Wakes the read waiting for the next chunk or the end. */
  private _wake: (() => void) | undefined;
  private _decoder: Decoder<AGUI.Event>;
  private _run: CurrentRun | undefined;
  private _ended = false;
  private _failure: Ably.ErrorInfo | undefined;
  /** Whether the channel has reached ATTACHED since the subscription began watching it. */
  private _attachedSinceWatching = false;
  /** Whether the application is detaching the channel, or detached it and has not attached it again. */
  private _detachedByApplication = false;

  /**
   * Start reading the channel.
   * @param options - See {@link RunSubscriptionOptions}.
   */
  constructor(options: RunSubscriptionOptions) {
    this._channel = options.channel;
    this._logger = options.logger.withContext({ component: 'RunSubscription' });
    this._signal = options.signal;
    this._isLeftOut = options.isLeftOut;
    this._onEnd = options.onEnd;
    this._decoder = this._newDecoder();
    if (this._signal?.aborted) this.end();
    else this._signal?.addEventListener('abort', this._onAbort, { once: true });
    this._attached = this._start();
    // A subscription that no send() waits for must not leave a failure to
    // attach as an unhandled rejection. The same promise still rejects for a
    // send() that awaits it, and read() throws the failure.
    this._attached.catch(() => {
      /* rejects for a send() that awaits it; read() throws the failure */
    });
  }

  /**
   * Settles once the channel is attached with the subscription's listener on
   * it, so a run posted from then on cannot miss its first events. Rejects
   * when the subscription cannot read the channel, or ends first.
   * @returns The wait.
   */
  get attached(): Promise<void> {
    return this._attached;
  }

  /**
   * Whether the subscription has ended.
   * @returns True once it ended, however it ended.
   */
  get ended(): boolean {
    return this._ended;
  }

  /**
   * The chunks of the runs the subscription reads, for `ChatClient`. It
   * completes when the subscription ends without an error, and throws when it
   * ends with one, once the chunks handed on before the failure are read.
   * Stopping the read ends the subscription.
   * @yields {StreamChunk} Each chunk, in channel order.
   */
  async *read(): AsyncGenerator<StreamChunk> {
    try {
      for (;;) {
        const chunk = this._chunks.shift();
        if (chunk !== undefined) {
          yield chunk;
          continue;
        }
        if (this._failure !== undefined) throw this._failure;
        if (this._ended) return;
        await new Promise<void>((resolve) => {
          this._wake = resolve;
        });
      }
    } finally {
      this.end();
    }
  }

  /**
   * End the subscription: unsubscribe, stop watching the channel, and end
   * `read()`, with `error` when it failed. The channel stays attached.
   * Ignored once the subscription has ended.
   * @param error - The failure, if any.
   */
  end(error?: Ably.ErrorInfo): void {
    if (this._ended) return;
    this._ended = true;
    this._failure = error;
    // Ended without a failure, the read has nothing more to hand on: the
    // subscription ends when ChatClient stops reading, or the page closes
    // its Ably client.
    if (error === undefined) this._chunks.length = 0;
    this._signal?.removeEventListener('abort', this._onAbort);
    this._channel.off(this._onStateChange);
    this._channel.unsubscribe(this._listener);
    this._wakeRead();
    this._onEnd(this);
  }

  /** End the subscription when ChatClient aborts its signal. Bound once, so `end()` removes the same listener. */
  private readonly _onAbort = (): void => {
    this._logger.debug('RunSubscription._onAbort(); ChatClient aborted the subscription');
    this.end();
  };

  /**
   * Wait for a detach in flight to finish, then watch the channel, subscribe
   * and attach it. The watch on the channel's continuity starts only now: a
   * detach that finished before the subscription began must not count as
   * losing continuity. A failure ends the subscription with it.
   * @throws {Ably.ErrorInfo} The failure to read the channel, or `OperationCancelled`, named `AbortError`, when the subscription ends before the channel attached.
   */
  private async _start(): Promise<void> {
    // A function rather than a plain field check: after the first check
    // TypeScript assumes the field stays false, though `end()` can set it
    // during the awaits below.
    const isEnded = (): boolean => this._ended;
    const channel = this._channel;
    // ably-js takes the DETACHED that answers a detach as an attach in flight
    // failing, and suspends the channel. So a detach in flight, such as the
    // application letting the channel go, must finish first.
    if (!isEnded() && channel.state === 'detaching') {
      this._logger.debug('RunSubscription._start(); waiting for a detach in flight');
      await nextStateChange(channel);
    }
    if (isEnded()) throw endedBeforeAttach();
    this._attachedSinceWatching = channel.state === 'attached';
    channel.on(this._onStateChange);
    try {
      // ably-js refuses to subscribe on a FAILED channel until something
      // attaches it again, so a subscription on one ends with that refusal.
      await channel.subscribe(this._listener);
      // Subscribing attaches the channel unless the application turned that
      // off, as `<ChannelProvider>` does.
      if (!isEnded()) await channel.attach();
    } catch (error) {
      if (isEnded()) throw endedBeforeAttach();
      const failure = wrapReadError(error);
      this._logger.error('RunSubscription._start(); unable to read the channel', { error: failure.message });
      this.end(failure);
      throw failure;
    }
    if (isEnded()) throw endedBeforeAttach();
    this._logger.debug('RunSubscription._start(); attached');
  }

  /**
   * A decoder of the subscription's own, so it decodes every message it reads
   * whole, with a failure in a run the subscription hands on ending it.
   * @returns The decoder.
   */
  private _newDecoder(): Decoder<AGUI.Event> {
    const decoder = agUiDecoder({ logger: this._logger });
    decoder.onError((error) => {
      this._onUndecodable(error);
    });
    return decoder;
  }

  /**
   * Decode each message the channel delivers, and take its events. Bound
   * once, so `end()` unsubscribes the same listener.
   * @param message - The message.
   */
  private readonly _listener = (message: Ably.InboundMessage): void => {
    for (const { event } of this._decoder.decode(message)) {
      // A decode failure can end the subscription.
      if (this._ended) return;
      if (event !== undefined) this._take(event);
    }
  };

  /**
   * Hand on a chunk of a run that started while the subscription read the
   * channel, unless the connection leaves that run out. A `RUN_STARTED`
   * begins a run: the chunks after it are that run's, a `RUN_ERROR` without
   * a `runId` included.
   * @param chunk - The chunk.
   */
  private _take(chunk: StreamChunk): void {
    const runId = runStartedBy(chunk);
    if (runId !== undefined) {
      const leftOut = this._isLeftOut(runId);
      this._run = { runId, leftOut };
      this._logger.debug('RunSubscription._take(); a run started', { runId, leftOut });
    }
    const run = this._run;
    // The rest of a run that started before the subscription read the channel.
    if (run === undefined) return;
    if (!run.leftOut && this._isLeftOut(run.runId)) {
      this._logger.debug('RunSubscription._take(); the connection leaves the rest of the run out', {
        runId: run.runId,
      });
      run.leftOut = true;
    }
    if (run.leftOut) return;
    this._chunks.push(chunk);
    this._wakeRead();
  }

  /**
   * End the subscription with a decode failure in a run it hands on, since
   * the run would miss an event. A failure outside such a run misses nothing
   * this tab shows.
   * @param error - The decoder's error.
   */
  private _onUndecodable(error: Ably.ErrorInfo): void {
    const run = this._run;
    if (this._ended || run === undefined || run.leftOut || this._isLeftOut(run.runId)) return;
    this._logger.error('RunSubscription._onUndecodable(); a message of the run cannot be decoded', {
      runId: run.runId,
    });
    this.end(error);
  }

  /**
   * Follow the channel's state. Before the first ATTACHED the channel is
   * coming up. After it, the application detaching the channel and attaching
   * it again restarts the read at the next `RUN_STARTED`; a DETACHED with no
   * detach before it, as when the page closes its Ably client, ends the
   * subscription; and losing continuity otherwise fails it, since a run may
   * have missed events. Bound once, so `end()` removes the same listener.
   * @param stateChange - The channel's state change.
   */
  private readonly _onStateChange = (stateChange: Ably.ChannelStateChange): void => {
    if (this._ended) return;
    const { current } = stateChange;
    if (!this._attachedSinceWatching) {
      if (current === 'attached') this._attachedSinceWatching = true;
      return;
    }
    if (current === 'detaching') {
      this._logger.debug('RunSubscription._onStateChange(); the application is detaching the channel');
      this._detachedByApplication = true;
      return;
    }
    if (current === 'detached' && !this._detachedByApplication) {
      this._logger.info('RunSubscription._onStateChange(); the channel became detached, so the subscription ends');
      this.end();
      return;
    }
    if (current === 'detached' || current === 'attaching') return;
    if (current === 'attached' && this._detachedByApplication) {
      this._logger.debug(
        'RunSubscription._onStateChange(); the application attached the channel again, so the subscription reads from the next run',
      );
      this._detachedByApplication = false;
      this._run = undefined;
      this._decoder = this._newDecoder();
      return;
    }
    const lost = continuityLost(stateChange);
    if (lost === undefined) return;
    this._logger.error('RunSubscription._onStateChange(); the channel lost continuity', {
      current,
      resumed: stateChange.resumed,
    });
    this.end(lost);
  };

  /** Wake the read if it waits for a chunk or the end. */
  private _wakeRead(): void {
    const wake = this._wake;
    this._wake = undefined;
    wake?.();
  }
}
