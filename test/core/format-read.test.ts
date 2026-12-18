import type * as Ably from '@ably/pubsub-core';
import { describe, expect, it } from 'vitest';

import type { MessageDelivery } from '../../src/core/format.js';
import { eventOf, readDelta } from '../../src/core/format-read.js';
import { ErrorCode } from '../../src/errors.js';

interface Delta {
  type: 'delta';
  id: string;
  text: string;
}

/**
 * A fixture delivery.
 * @param data - The message's data as it now stands.
 * @param operations - The operations that brought it there.
 * @returns The delivery.
 */
const delivery = (data: unknown, operations: Ably.MessagePatchDataOperation[]): MessageDelivery => ({
  // CAST: a fixture inbound message with the field a format reads.
  message: { name: 'events', data } as Ably.InboundMessage,
  operations,
});

const read = (event: Delta, operations: Ably.MessagePatchDataOperation[]): Delta | undefined =>
  readDelta(delivery(event, operations), '/text', event, (text) => ({ ...event, text }));

describe('eventOf', () => {
  it('gives a message’s data as the event', () => {
    const data = { type: 'delta', id: 't1', text: 'Hel' };

    expect(eventOf<Delta>(delivery(data, []).message)).toBe(data);
  });

  it.each([
    ['a string', 'not an event'],
    ['nothing', undefined],
    ['an object with no type', { id: 't1' }],
    ['an object whose type is not a string', { type: 1 }],
  ])('throws MessageDecodeFailed for data that is %s', (_, data) => {
    expect(() => eventOf(delivery(data, []).message)).toThrowErrorInfo({
      code: ErrorCode.MessageDecodeFailed,
      statusCode: 500,
      message: 'unable to read message; its data is not an event with a type',
    });
  });
});

describe('readDelta', () => {
  const event: Delta = { type: 'delta', id: 't1', text: 'Hello' };

  it('gives the event as it is for a delivery of the whole message', () => {
    expect(read(event, [{ op: 'set', data: event }])).toBe(event);
    expect(read(event, [{ op: 'set', path: '', data: event }])).toBe(event);
  });

  it('gives the event with the text appended at the path', () => {
    expect(read(event, [{ op: 'append', path: '/text', data: 'lo' }])).toEqual({ ...event, text: 'lo' });
  });

  it('joins every append at the path in order, since one patch can hold several deltas', () => {
    expect(
      read(event, [
        { op: 'append', path: '/text', data: 'l' },
        { op: 'set', path: '/id', data: 't1' },
        { op: 'append', path: '/text', data: 'o' },
      ]),
    ).toEqual({ ...event, text: 'lo' });
  });

  it('gives nothing when the delivery appended no text at the path', () => {
    expect(read(event, [{ op: 'append', path: '/text', data: '' }])).toBeUndefined();
    expect(read(event, [{ op: 'append', path: '/other', data: 'x' }])).toBeUndefined();
    expect(read(event, [{ op: 'set', path: '/text', data: 'Howdy' }])).toBeUndefined();
    expect(read(event, [{ op: 'remove', path: '/id' }])).toBeUndefined();
  });
});
