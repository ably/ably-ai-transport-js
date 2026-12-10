import * as Ably from '@ably/pubsub-core';
import type * as AGUI from '@ag-ui/client';

import type { Delivery } from '../../core/codec/index.js';
import type { Decoder } from '../../core/decoder/index.js';
import { ErrorCode } from '../../errors.js';
import type { Logger } from '../../logger.js';
import { wrapReadError } from '../../utils.js';
import { agUiDecoder } from '../decoder.js';

/** Options for {@link ChannelRead}. */
export interface ChannelReadOptions {
  /** The thread's channel. */
  channel: Ably.RealtimeChannel;
  /** The agent's logger. */
  logger: Logger;
  /** Called once the channel is attached. */
  onAttached: () => void;
  /**
   * Called with each event that arrives, in channel order.
   * @param event - The event.
   */
  onEvent: (event: AGUI.Event) => void;
  /**
   * Called when a message that arrives cannot be decoded.
   * @param error - The decoder's error.
   */
  onUndecodable: (error: Ably.ErrorInfo) => void;
  /**
   * Called once when the read cannot go on: with an error when the channel
   * could not be read or lost continuity, and without one when the channel
   * became DETACHED, as it does when the page closes its Ably client.
   * @param error - The failure, if any.
   */
  onEnd: (error?: Ably.ErrorInfo) => void;
}

const nextStateChange = async (channel: Ably.RealtimeChannel): Promise<void> => {
  await new Promise<void>((resolve) => {
    const changed = (): void => {
      channel.off(changed);
      resolve();
    };
    channel.on(changed);
  });
};

const eventsOf = (deliveries: Delivery<AGUI.Event>[]): AGUI.Event[] =>
  deliveries.flatMap(({ event }) => (event === undefined ? [] : [event]));

const continuityLost = (stateChange: Ably.ChannelStateChange): Ably.ErrorInfo | undefined => {
  const { current, resumed, reason } = stateChange;
  let how: string;
  if (current === 'failed' || current === 'suspended') how = `the channel became ${current}`;
  else if (current === 'attached' && !resumed) how = 'the channel attached again without resuming';
  else return undefined;
  return new Ably.ErrorInfo(
    `unable to read the channel; ${how}, so the run may be missing events`,
    ErrorCode.SessionContinuityNotGuaranteed,
    500,
    reason,
  );
};

/** One read of a thread's channel, from its creation until it ends or is released. */
export class ChannelRead {
  private readonly _channel: Ably.RealtimeChannel;
  private readonly _logger: Logger;
  private readonly _options: ChannelReadOptions;
  private readonly _decoder: Decoder<AGUI.Event>;
  private _released = false;
  private _ended = false;
  private _attachedSinceWatching = false;

  /**
   * Start reading.
   * @param options - See {@link ChannelReadOptions}.
   */
  constructor(options: ChannelReadOptions) {
    this._options = options;
    this._channel = options.channel;
    this._logger = options.logger.withContext({ component: 'ChannelRead', channel: options.channel.name });
    this._decoder = agUiDecoder({ logger: this._logger });
    this._decoder.onError((error) => {
      if (!this._released && !this._ended) this._options.onUndecodable(error);
    });
    void this._start();
  }

  /**
   * Stop reading: unsubscribe, and stop watching the channel. The channel
   * stays attached. Idempotent.
   */
  release(): void {
    if (this._released) return;
    this._released = true;
    this._logger.trace('ChannelRead.release();');
    this._channel.off(this._onStateChange);
    this._channel.unsubscribe(this._listener);
  }

  private async _start(): Promise<void> {
    const isReleased = (): boolean => this._released;
    const channel = this._channel;
    if (channel.state === 'detaching') {
      this._logger.debug('ChannelRead._start(); waiting for a detach in flight');
      await nextStateChange(channel);
      if (isReleased()) return;
    }
    this._attachedSinceWatching = channel.state === 'attached';
    channel.on(this._onStateChange);
    try {
      await channel.subscribe(this._listener);
      if (isReleased()) return;
      await channel.attach();
      if (isReleased()) return;
      this._logger.debug('ChannelRead._start(); attached');
      this._options.onAttached();
    } catch (error) {
      if (isReleased()) return;
      const failure = wrapReadError(error);
      this._logger.error('ChannelRead._start(); unable to read the channel', { error: failure.message });
      this._end(failure);
    }
  }

  private readonly _listener = (message: Ably.InboundMessage): void => {
    if (this._isOver()) return;
    for (const event of eventsOf(this._decoder.decode(message))) {
      if (this._isOver()) return;
      this._options.onEvent(event);
    }
  };

  private _isOver(): boolean {
    return this._released || this._ended;
  }

  private readonly _onStateChange = (stateChange: Ably.ChannelStateChange): void => {
    if (this._released || this._ended) return;
    if (!this._attachedSinceWatching) {
      if (stateChange.current === 'attached') this._attachedSinceWatching = true;
      return;
    }
    if (stateChange.current === 'detached') {
      this._logger.info('ChannelRead._onStateChange(); the channel became detached, so the read ends');
      this._end();
      return;
    }
    const lost = continuityLost(stateChange);
    if (lost === undefined) return;
    this._logger.error('ChannelRead._onStateChange(); the channel lost continuity', {
      current: stateChange.current,
      resumed: stateChange.resumed,
    });
    this._end(lost);
  };

  private _end(error?: Ably.ErrorInfo): void {
    if (this._ended) return;
    this._ended = true;
    this._options.onEnd(error);
  }
}
