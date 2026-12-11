import type * as Ably from '@ably/pubsub-core';
import { describe, expect, it, vi } from 'vitest';

import { isContinuityLost, watchOnceAttached } from '../../../src/core/client/continuity.js';

/**
 * A state change with the fields a reader looks at.
 * @param current - The state the channel moved to.
 * @param resumed - Whether an attach resumed; true by default.
 * @returns The state change.
 */
const change = (current: Ably.ChannelState, resumed = true): Ably.ChannelStateChange =>
  // CAST: a fixture state change with the fields the watch reads.
  ({ current, resumed }) as Ably.ChannelStateChange;

/**
 * A channel in `state` that keeps the state listeners it is given.
 * @param state - The channel's state when the watch begins.
 * @returns The channel, and a function that delivers a state change to its listeners.
 */
const channelIn = (
  state: Ably.ChannelState,
): { channel: Ably.RealtimeChannel; emit: (stateChange: Ably.ChannelStateChange) => void } => {
  const listeners = new Set<(stateChange: Ably.ChannelStateChange) => void>();
  // CAST: a fixture channel with the three members the watch uses.
  const channel = {
    state,
    on: (listener: (stateChange: Ably.ChannelStateChange) => void) => listeners.add(listener),
    off: (listener: (stateChange: Ably.ChannelStateChange) => void) => listeners.delete(listener),
  } as unknown as Ably.RealtimeChannel;
  return {
    channel,
    emit: (stateChange) => {
      for (const listener of listeners) listener(stateChange);
    },
  };
};

describe('isContinuityLost', () => {
  it('is true for FAILED, SUSPENDED and an attach that did not resume', () => {
    expect(isContinuityLost(change('failed'))).toBe(true);
    expect(isContinuityLost(change('suspended'))).toBe(true);
    expect(isContinuityLost(change('attached', false))).toBe(true);
  });

  it('is false for an attach that resumed and for the states a channel passes through', () => {
    expect(isContinuityLost(change('attached'))).toBe(false);
    expect(isContinuityLost(change('attaching'))).toBe(false);
    expect(isContinuityLost(change('detaching'))).toBe(false);
    expect(isContinuityLost(change('detached'))).toBe(false);
  });
});

describe('watchOnceAttached', () => {
  it('hands on nothing until the channel has been ATTACHED, the attach itself included', () => {
    const { channel, emit } = channelIn('detached');
    const onChange = vi.fn();
    watchOnceAttached(channel, onChange);

    emit(change('attaching'));
    emit(change('attached', false));
    expect(onChange).not.toHaveBeenCalled();

    const suspended = change('suspended');
    emit(suspended);
    expect(onChange).toHaveBeenCalledExactlyOnceWith(suspended);
  });

  it('hands on every state change of a channel that was ATTACHED when the watch began', () => {
    const { channel, emit } = channelIn('attached');
    const onChange = vi.fn();
    watchOnceAttached(channel, onChange);

    const detached = change('detached');
    emit(detached);
    expect(onChange).toHaveBeenCalledExactlyOnceWith(detached);
  });

  it('hands on nothing once stopped', () => {
    const { channel, emit } = channelIn('attached');
    const onChange = vi.fn();
    const stop = watchOnceAttached(channel, onChange);

    stop();
    emit(change('failed'));
    expect(onChange).not.toHaveBeenCalled();
  });
});
