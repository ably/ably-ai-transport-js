/**
 * What a client adapter needs to know of a channel's state while it reads it:
 * whether the messages it has read still run on unbroken.
 */

import type * as Ably from '@ably/pubsub-core';

/**
 * Whether a state change of an attached channel means its reader may have
 * missed messages: FAILED or SUSPENDED, where no more arrive, or ATTACHED with
 * `resumed: false`, an UPDATE included, where some were lost.
 * @param stateChange - The state change.
 * @returns True when continuity was lost.
 */
export const isContinuityLost = (stateChange: Ably.ChannelStateChange): boolean => {
  const { current, resumed } = stateChange;
  return current === 'failed' || current === 'suspended' || (current === 'attached' && !resumed);
};

/**
 * Watch a channel's state from the first time it is ATTACHED. The state
 * changes before that are the channel coming up, so a detach that finished
 * before the watch began, or the attach the reader itself asked for, is not
 * handed on.
 * @param channel - The channel.
 * @param onChange - Called with each state change once the channel has been ATTACHED.
 * @returns A function that stops the watch.
 */
export const watchOnceAttached = (
  channel: Ably.RealtimeChannel,
  onChange: (stateChange: Ably.ChannelStateChange) => void,
): (() => void) => {
  let attached = channel.state === 'attached';
  const listener = (stateChange: Ably.ChannelStateChange): void => {
    if (attached) onChange(stateChange);
    else if (stateChange.current === 'attached') attached = true;
  };
  channel.on(listener);
  return () => {
    channel.off(listener);
  };
};
