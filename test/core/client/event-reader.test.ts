import type * as Ably from '@ably/pubsub-core';
import { describe, expect, it } from 'vitest';

import { EventReader } from '../../../src/core/client/event-reader.js';
import { ErrorCode } from '../../../src/errors.js';
import { LogLevel } from '../../../src/logger.js';
import { recordingLogger, silentLogger } from '../../helper/logger.js';
import {
  TEST_MESSAGE_NAME,
  testAdapter,
  testEndOf,
  type TestEvent,
  testStreamOf,
  textEvents,
} from '../../helper/test-events.js';
import { channelWireOf } from '../../helper/wire.js';

const readerWith = (logger = silentLogger): EventReader<TestEvent> =>
  new EventReader({ messageName: TEST_MESSAGE_NAME, streamOf: testStreamOf, endOf: testEndOf, logger });

/**
 * What a reader hands on for a run of deliveries.
 * @param reader - The reader.
 * @param messages - The deliveries, in order.
 * @returns The events, leaving out the deliveries that carry none.
 */
const readAll = (reader: EventReader<TestEvent>, messages: Ably.InboundMessage[]): TestEvent[] =>
  messages.flatMap((message) => {
    const event = reader.read(message);
    return event === undefined ? [] : [event];
  });

/**
 * A copy of a delivery with some of its fields replaced.
 * @param message - The delivery.
 * @param fields - The fields to replace.
 * @returns The copy.
 */
const withFields = (message: Ably.InboundMessage | undefined, fields: object): Ably.InboundMessage => {
  if (message === undefined) throw new Error('no message to copy');
  // CAST: a fixture inbound message with the fields the reader reads.
  return { ...message, ...fields };
};

describe('EventReader', () => {
  it('reads a stream delivered live as the events the agent wrote', async () => {
    const events = textEvents('t1', 'Hel', 'lo', '!');
    const { live } = await channelWireOf((channel) => testAdapter(channel), events);

    expect(live.map((m) => m.action)).toContain('message.patch');
    expect(readAll(readerWith(), live)).toEqual(events);
  });

  it('reads a stream from history as one delta carrying all its text', async () => {
    const { stored } = await channelWireOf((channel) => testAdapter(channel), textEvents('t1', 'Hel', 'lo'));

    expect(readAll(readerWith(), stored)).toEqual([
      { type: 'text-start', id: 't1' },
      { type: 'text-delta', id: 't1', delta: 'Hello' },
      { type: 'text-end', id: 't1' },
    ]);
  });

  it('hands on only the text it has not handed on when a stream it holds arrives whole again', async () => {
    const { live } = await channelWireOf((channel) => testAdapter(channel), textEvents('t1', 'Hel', 'lo'));
    const [, first, patch] = live;
    const reader = readerWith();
    readAll(
      reader,
      [first, patch].flatMap((m) => (m === undefined ? [] : [m])),
    );

    const repaired = withFields(first, {
      action: 'message.update',
      data: { type: 'text-delta', id: 't1', delta: 'Hello there' },
      version: { serial: 'zz' },
    });

    expect(reader.read(repaired)).toEqual({ type: 'text-delta', id: 't1', delta: ' there' });
    expect(reader.read(repaired)).toBeUndefined();
  });

  it('passes over a delivery at or before the version it has read, so history can overlap live delivery', async () => {
    const { live } = await channelWireOf((channel) => testAdapter(channel), textEvents('t1', 'Hel', 'lo'));
    // The stream's message while it is open: its create, then its patch.
    const open = live.slice(1, -1);
    const reader = readerWith();

    expect(readAll(reader, open)).toEqual([
      { type: 'text-delta', id: 't1', delta: 'Hel' },
      { type: 'text-delta', id: 't1', delta: 'lo' },
    ]);
    expect(readAll(reader, open)).toEqual([]);
  });

  it('passes over a message under another name, and a patch to a message it does not hold', async () => {
    const { live } = await channelWireOf((channel) => testAdapter(channel), textEvents('t1', 'Hel', 'lo'));
    const patch = live.find((m) => m.action === 'message.patch');
    const { logger, messages } = recordingLogger(LogLevel.Debug);
    const reader = readerWith(logger);

    expect(reader.read(withFields(live[0], { name: 'another' }))).toBeUndefined();
    expect(reader.read(withFields(patch, {}))).toBeUndefined();
    expect(messages).toContain('EventReader.read(); passing over a patch to a message the reader does not hold');
  });

  it('hands on an event of a type the client adapter does not know, as it is', async () => {
    const { live } = await channelWireOf((channel) => testAdapter(channel), [{ type: 'note', text: 'n' }]);
    const unknown = withFields(live[0], { data: { type: 'added-later', value: 1 } });

    expect(readerWith().read(unknown)).toEqual({ type: 'added-later', value: 1 });
  });

  it('forgets a stream when the event that ends it arrives', async () => {
    const { live } = await channelWireOf((channel) => testAdapter(channel), textEvents('t1', 'Hel', 'lo'));
    const patch = live.find((m) => m.action === 'message.patch');
    const reader = readerWith();
    readAll(reader, live);

    expect(reader.read(withFields(patch, { version: { serial: 'zz' } }))).toBeUndefined();
  });

  it('throws MessageDecodeFailed for a message of the adapter’s that holds no object', async () => {
    const { live } = await channelWireOf((channel) => testAdapter(channel), [{ type: 'note', text: 'n' }]);

    expect(() => readerWith().read(withFields(live[0], { data: 'not an event' }))).toThrowErrorInfo({
      code: ErrorCode.MessageDecodeFailed,
      statusCode: 500,
      message: 'unable to read message; its data is not an object',
    });
  });

  it('throws MessageDecodeFailed for a patch that does anything but append to the stream’s text', async () => {
    const { live } = await channelWireOf((channel) => testAdapter(channel), textEvents('t1', 'Hel', 'lo'));
    const [, first] = live;
    const patch = live.find((m) => m.action === 'message.patch');
    const reader = readerWith();
    readAll(reader, first === undefined ? [] : [first]);

    const elsewhere = withFields(patch, { patches: { data: [{ op: 'append', path: '/id', data: 'x' }] } });

    expect(() => reader.read(elsewhere)).toThrowErrorInfoWithCode(ErrorCode.MessageDecodeFailed);
  });
});
