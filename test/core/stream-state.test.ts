import { describe, expect, it } from 'vitest';

import { extrasInState, hasEnded } from '../../src/core/stream-state.js';

describe('extrasInState', () => {
  it('carries the state alone when the message has no extras', () => {
    expect(extrasInState(undefined, 'streaming')).toEqual({ ai: { streamState: 'streaming' } });
  });

  it('keeps the message’s headers, and replaces the state it had', () => {
    const extras = { headers: { turn: 't1' }, ai: { streamState: 'streaming' } };
    expect(extrasInState(extras, 'complete')).toEqual({ headers: { turn: 't1' }, ai: { streamState: 'complete' } });
  });

  it('leaves out every other key, which is not the writer’s to send back', () => {
    expect(extrasInState({ headers: { turn: 't1' }, userClaim: 'c' }, 'aborted')).toEqual({
      headers: { turn: 't1' },
      ai: { streamState: 'aborted' },
    });
  });
});

describe('hasEnded', () => {
  it.each(['complete', 'aborted'])('is true for a message whose stream is %s', (streamState) => {
    expect(hasEnded({ ai: { streamState } })).toBe(true);
  });

  it.each([
    ['is streaming', { ai: { streamState: 'streaming' } }],
    ['carries a state the SDK does not know', { ai: { streamState: 'paused' } }],
    ['carries no state', { headers: { turn: 't1' } }],
    ['has no extras', undefined],
    ['has an ai that is not an object', { ai: 'complete' }],
  ])('is false for a message that %s', (_, extras) => {
    expect(hasEnded(extras)).toBe(false);
  });
});
