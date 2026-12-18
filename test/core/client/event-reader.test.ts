import type * as Ably from '@ably/pubsub-core';
import * as AblyErrors from '@ably/pubsub-core';
import { describe, expect, it } from 'vitest';

import {
  createEventReader,
  type EventReader,
  type EventReaderOptions,
  type ReadableFormat,
} from '../../../src/core/client/event-reader.js';
import type { MessageDelivery } from '../../../src/core/format.js';
import { ErrorCode } from '../../../src/errors.js';
import { LogLevel } from '../../../src/logger.js';
import { recordingLogger } from '../../helper/logger.js';
import { TEST_MESSAGE_NAME, testAdapter, type TestEvent, testFormat, textEvents } from '../../helper/test-codec.js';
import { asWholeUpdates, channelWireOf } from '../../helper/wire.js';

const readerWith = (options?: EventReaderOptions): EventReader<TestEvent> => createEventReader(testFormat, options);

/**
 * A format whose `read` hands back the delivery it was given, so a test
 * asserts what the reader gives a format.
 */
const deliveryFormat: ReadableFormat<MessageDelivery> = { name: TEST_MESSAGE_NAME, read: (delivery) => delivery };

/**
 * What a reader hands on for a run of deliveries.
 * @param reader - The reader.
 * @param messages - The deliveries, in order.
 * @returns The events, leaving out the deliveries that carry none.
 */
const readAll = <E>(reader: EventReader<E>, messages: Ably.InboundMessage[]): E[] =>
  messages.flatMap((message) => {
    const read = reader.read(message);
    return read === undefined ? [] : [read.event];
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

/**
 * A fixture delivery of a whole message.
 * @param action - How the channel delivered it.
 * @param serial - The message's serial.
 * @param data - The message's data.
 * @param version - The delivery's version, the serial by default.
 * @returns The delivery.
 */
const whole = (
  action: 'message.create' | 'message.update',
  serial: string,
  data: unknown,
  version = serial,
): Ably.InboundMessage =>
  // CAST: a fixture inbound message with the fields the reader reads.
  ({ name: TEST_MESSAGE_NAME, action, serial, data, version: { serial: version } }) as Ably.InboundMessage;

/**
 * A fixture patch to a message's data.
 * @param serial - The message's serial.
 * @param version - The patch's version.
 * @param operations - The patch's data operations.
 * @returns The delivery.
 */
const patchOf = (serial: string, version: string, operations: Ably.MessagePatchDataOperation[]): Ably.InboundMessage =>
  // CAST: as above.
  ({
    name: TEST_MESSAGE_NAME,
    action: 'message.patch',
    serial,
    version: { serial: version },
    patches: { data: operations },
  }) as Ably.InboundMessage;

/**
 * A fixture patch that appends text at paths of a message's data.
 * @param serial - The message's serial.
 * @param version - The patch's version.
 * @param appends - The text to append, by JSON Pointer path.
 * @returns The delivery.
 */
const patch = (serial: string, version: string, appends: Record<string, string>): Ably.InboundMessage =>
  patchOf(
    serial,
    version,
    Object.entries(appends).map(([path, data]) => ({ op: 'append', path, data })),
  );

const delta = (id: string, text: string): TestEvent => ({ type: 'text-delta', id, delta: text });

/**
 * A copy of a whole delivery carrying a stream state.
 * @param message - The delivery.
 * @param streamState - The state its message says its stream is in.
 * @returns The copy.
 */
const inState = (message: Ably.InboundMessage, streamState: string): Ably.InboundMessage =>
  withFields(message, { extras: { ai: { streamState } } });

describe('createEventReader', () => {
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

  it('hands on the message as it stands with each event: its headers, and all its text so far', async () => {
    const { live } = await channelWireOf(
      (channel) => testAdapter(channel, { headers: { requestId: 'r1' } }),
      textEvents('t1', 'Hel', 'lo'),
    );
    const reader = readerWith();
    const [, first, second] = live.map((message) => reader.read(message));

    expect(first?.message).toBe(live[1]);
    expect(second?.event).toEqual({ type: 'text-delta', id: 't1', delta: 'lo' });
    expect(second?.message).toMatchObject({
      action: 'message.update',
      serial: live[1]?.serial,
      version: live[2]?.version,
      data: { type: 'text-delta', id: 't1', delta: 'Hello' },
      extras: { headers: { requestId: 'r1' } },
    });
  });

  describe('what it gives the format’s read', () => {
    it('gives the first delivery of a message as one set of the whole of its data, a create or an update', () => {
      const reader = createEventReader(deliveryFormat);
      const created = whole('message.create', 's1', delta('t1', 'Hel'));
      const updated = whole('message.update', 's2', delta('t2', 'Hello'), 's2:v4');

      expect(reader.read(created)?.event).toEqual({
        message: created,
        operations: [{ op: 'set', data: delta('t1', 'Hel') }],
      });
      expect(reader.read(updated)?.event).toEqual({
        message: updated,
        operations: [{ op: 'set', data: delta('t2', 'Hello') }],
      });
    });

    it('gives a patch’s own operations as the channel delivered them, with the message they brought about', () => {
      const reader = createEventReader(deliveryFormat);
      reader.read(whole('message.create', 's1', { type: 'tool', status: 'pending', input: '{"a"', note: 'n' }));
      const operations: Ably.MessagePatchDataOperation[] = [
        { op: 'set', path: '/status', data: 'running' },
        { op: 'append', path: '/input', data: ':1' },
        { op: 'append', path: '/input', data: '}' },
        { op: 'remove', path: '/note' },
      ];

      const read = reader.read(patchOf('s1', 's1:v1', operations));

      expect(read?.event.operations).toEqual(operations);
      expect(read?.event.message.data).toEqual({ type: 'tool', status: 'running', input: '{"a":1}' });
      expect(read?.message).toBe(read?.event.message);
    });

    it('gives a set the channel delivered as JSON text its value', () => {
      const reader = createEventReader(deliveryFormat);
      reader.read(whole('message.create', 's1', { type: 'tool', result: 'none', count: 0 }));

      const read = reader.read(
        patchOf('s1', 's1:v1', [
          { op: 'set', path: '/result', data: '{"ok":true}', encoding: 'json' },
          { op: 'set', path: '/count', data: '2', encoding: 'json' },
          { op: 'set', path: '/text', data: '{"not":"parsed"}' },
        ]),
      );

      expect(read?.event.operations).toEqual([
        { op: 'set', path: '/result', data: { ok: true } },
        { op: 'set', path: '/count', data: 2 },
        { op: 'set', path: '/text', data: '{"not":"parsed"}' },
      ]);
      expect(read?.event.message.data).toEqual({
        type: 'tool',
        result: { ok: true },
        count: 2,
        text: '{"not":"parsed"}',
      });
    });

    it('gives a whole update to a message it holds as the operations that take the one to the other', () => {
      const reader = createEventReader(deliveryFormat);
      reader.read(
        whole('message.create', 's1', { type: 'tool', status: 'pending', delta: { 'a/b': 'Hel' }, note: 'n' }),
      );
      const updated = whole(
        'message.update',
        's1',
        { type: 'tool', status: 'running', delta: { 'a/b': 'Hello' }, result: { ok: true } },
        's1:v3',
      );

      expect(reader.read(updated)?.event).toEqual({
        message: updated,
        operations: [
          { op: 'set', path: '/status', data: 'running' },
          { op: 'append', path: '/delta/a~1b', data: 'lo' },
          { op: 'remove', path: '/note' },
          { op: 'set', path: '/result', data: { ok: true } },
        ],
      });
    });

    it('derives an update’s operations from the message as its patches left it', () => {
      const reader = createEventReader(deliveryFormat);
      reader.read(whole('message.create', 's1', delta('t1', 'Hel')));
      reader.read(patch('s1', 's1:v1', { '/delta': 'lo' }));

      const read = reader.read(whole('message.update', 's1', delta('t1', 'Hello there'), 's1:v2'));

      expect(read?.event.operations).toEqual([{ op: 'append', path: '/delta', data: ' there' }]);
    });

    it('does not call read for a delivery that changes nothing in the data, and hands on no event', () => {
      const deliveries: MessageDelivery[] = [];
      const reader = createEventReader<MessageDelivery>({
        name: TEST_MESSAGE_NAME,
        read: (delivery) => {
          deliveries.push(delivery);
          return delivery;
        },
      });
      reader.read(whole('message.create', 's1', delta('t1', 'Hel')));

      expect(reader.read(whole('message.update', 's1', delta('t1', 'Hel'), 's1:v1'))).toBeUndefined();
      expect(reader.read(patch('s1', 's1:v2', {}))).toBeUndefined();
      expect(deliveries).toHaveLength(1);
    });

    it('hands on no event for a delivery read returns nothing for', () => {
      // eslint-disable-next-line unicorn/no-useless-undefined -- a read that returns nothing is what the test is of
      const reader = createEventReader<TestEvent>({ name: TEST_MESSAGE_NAME, read: () => undefined });

      expect(reader.read(whole('message.create', 's1', delta('t1', 'Hel')))).toBeUndefined();
    });

    it('throws the Ably.ErrorInfo read throws as it is, and logs it', () => {
      const { logger, messages } = recordingLogger(LogLevel.Error);
      const thrown = new AblyErrors.ErrorInfo('unable to read message; not mine', ErrorCode.MessageDecodeFailed, 500);
      const reader = createEventReader<TestEvent>(
        {
          name: TEST_MESSAGE_NAME,
          read: () => {
            throw thrown;
          },
        },
        { logger },
      );

      expect(() => reader.read(whole('message.create', 's1', delta('t1', 'Hel')))).toThrow(thrown);
      expect(messages).toEqual(["EventReader.read(); the format's read threw"]);
    });

    it('throws MessageDecodeFailed when read throws anything else', () => {
      const reader = createEventReader<TestEvent>({
        name: TEST_MESSAGE_NAME,
        read: () => {
          throw new TypeError('no such field');
        },
      });

      expect(() => reader.read(whole('message.create', 's1', delta('t1', 'Hel')))).toThrowErrorInfo({
        code: ErrorCode.MessageDecodeFailed,
        statusCode: 500,
        message: "unable to read message; the format's read threw: no such field",
      });
    });
  });

  it('applies a patch’s header operations to the message it hands on', () => {
    const reader = readerWith();
    reader.read(
      withFields(whole('message.create', 's1', delta('t1', 'Hel')), { extras: { headers: { requestId: 'r1' } } }),
    );
    const patched = withFields(patch('s1', 's1:v1', { '/delta': 'lo' }), {
      patches: {
        data: [{ op: 'append', path: '/delta', data: 'lo' }],
        extras: { headers: [{ op: 'set', key: 'status', value: 'streaming' }] },
      },
    });

    expect(reader.read(patched)?.message.extras).toEqual({ headers: { requestId: 'r1', status: 'streaming' } });
  });

  it('gives MessageDecodeFailed the Pub/Sub error as its cause when a patch does not apply', () => {
    const { logger, messages } = recordingLogger(LogLevel.Error);
    const reader = readerWith({ logger });
    reader.read(whole('message.create', 's1', delta('t1', 'Hel')));

    expect(() => reader.read(patch('s1', 's1:v1', { '/missing': 'x' }))).toThrowErrorInfo({
      code: ErrorCode.MessageDecodeFailed,
      statusCode: 500,
      message: 'unable to read message; a patch to message s1 does not apply to it',
      cause: { code: 40013, statusCode: 400 },
    });
    expect(messages).toEqual(['EventReader.read(); a patch does not apply to the message held']);
  });

  it('hands on only the text it has not handed on when a stream it holds arrives whole again', async () => {
    const { live } = await channelWireOf((channel) => testAdapter(channel), textEvents('t1', 'Hel', 'lo'));
    const [, first, second] = live;
    const reader = readerWith();
    readAll(
      reader,
      [first, second].flatMap((m) => (m === undefined ? [] : [m])),
    );

    const repaired = withFields(first, {
      action: 'message.update',
      data: { type: 'text-delta', id: 't1', delta: 'Hello there' },
      version: { serial: 'zz' },
    });

    expect(reader.read(repaired)?.event).toEqual({ type: 'text-delta', id: 't1', delta: ' there' });
    expect(reader.read(repaired)).toBeUndefined();
  });

  it('reads the events the agent wrote when every patch arrives instead as a whole update of its message', async () => {
    const events = textEvents('t1', 'Hel', 'lo', '!');
    const { live } = await channelWireOf((channel) => testAdapter(channel), events);
    const updates = asWholeUpdates(live);

    expect(updates.map((m) => m.action)).not.toContain('message.patch');
    expect(readAll(readerWith(), updates)).toEqual(events);
  });

  it('holds nothing of a delivery it throws for, so a later delivery of that version is read', () => {
    const reader = readerWith();
    reader.read(whole('message.create', 's1', delta('t1', 'Hel')));

    expect(() => reader.read(whole('message.create', 's2', 'not an event'))).toThrowErrorInfo({
      code: ErrorCode.MessageDecodeFailed,
    });
    expect(() => reader.read(patch('s1', 's1:v1', { '/missing': 'x' }))).toThrowErrorInfo({
      code: ErrorCode.MessageDecodeFailed,
    });
    expect(reader.read(whole('message.create', 's2', delta('t2', 'a')))?.event).toEqual(delta('t2', 'a'));
    expect(reader.read(patch('s1', 's1:v1', { '/delta': 'lo' }))?.event).toEqual(delta('t1', 'lo'));
  });

  it('reads the same text however a stream is delivered: patches, whole updates, or both', () => {
    const deliveries = [
      whole('message.create', 's1', delta('t1', 'a')),
      patch('s1', 's1:v1', { '/delta': 'b' }),
      whole('message.update', 's1', delta('t1', 'abcd'), 's1:v2'),
      patchOf('s1', 's1:v3', [
        { op: 'append', path: '/delta', data: 'e' },
        { op: 'append', path: '/delta', data: 'f' },
      ]),
    ];

    expect(readAll(readerWith(), deliveries)).toEqual([
      delta('t1', 'a'),
      delta('t1', 'b'),
      delta('t1', 'cd'),
      delta('t1', 'ef'),
    ]);
  });

  it('passes over a delivery at or before the version it has read, so history can overlap live delivery', async () => {
    const { live } = await channelWireOf((channel) => testAdapter(channel), textEvents('t1', 'Hel', 'lo'));
    const reader = readerWith();

    expect(readAll(reader, live)).toEqual(textEvents('t1', 'Hel', 'lo'));
    expect(readAll(reader, live)).toEqual([]);
  });

  it('gives nothing for an update or a patch that adds no text to a delta', () => {
    const reader = readerWith();
    reader.read(whole('message.create', 's1', { type: 'text-delta', id: 't1', delta: 'Hel' }));

    expect(
      reader.read(whole('message.update', 's1', { type: 'text-delta', id: 't1', delta: 'Hel' }, 's1:v1')),
    ).toBeUndefined();
    expect(reader.read(patch('s1', 's1:v2', { '/delta': '' }))).toBeUndefined();
    expect(reader.read(patch('s1', 's1:v3', {}))).toBeUndefined();
  });

  it('carries on from an update that replaces a delta’s text: nothing for it, then the text appended to it', () => {
    const reader = readerWith();
    reader.read(whole('message.create', 's1', delta('t1', 'Hello')));

    expect(reader.read(whole('message.update', 's1', delta('t1', 'Howdy'), 's1:v1'))).toBeUndefined();
    const read = reader.read(patch('s1', 's1:v2', { '/delta': '!' }));
    expect(read?.event).toEqual(delta('t1', '!'));
    expect(read?.message.data).toEqual(delta('t1', 'Howdy!'));
  });

  it.each(['complete', 'aborted'])(
    'hands on the text an update that sets its stream %s still adds, then lets go of the message’s content',
    (state) => {
      const { logger, messages } = recordingLogger(LogLevel.Debug);
      const reader = readerWith({ logger });
      reader.read(inState(whole('message.create', 's1', delta('t1', 'Hel')), 'streaming'));

      const ending = inState(whole('message.update', 's1', delta('t1', 'Hello'), 's1:v1'), state);
      expect(reader.read(ending)?.event).toEqual(delta('t1', 'lo'));
      expect(messages).toContain('EventReader.read(); stream ended, letting go of its content');
      // Its version is kept, so the same delivery from history adds nothing.
      expect(reader.read(ending)).toBeUndefined();
    },
  );

  it('keeps the content of a message that says its stream is streaming, or says nothing', () => {
    const reader = readerWith();
    reader.read(inState(whole('message.create', 's1', delta('t1', 'a')), 'streaming'));
    reader.read(whole('message.create', 's2', delta('t2', 'a')));

    expect(reader.read(patch('s1', 's1:v1', { '/delta': 'b' }))?.event).toEqual(delta('t1', 'b'));
    expect(reader.read(patch('s2', 's2:v1', { '/delta': 'b' }))?.event).toEqual(delta('t2', 'b'));
  });

  it('reads a stream that ended before it was first read as one event, and holds none of its content', () => {
    const reader = readerWith();
    const stored = inState(whole('message.update', 's1', delta('t1', 'Hello'), 's1:v2'), 'complete');

    expect(reader.read(stored)?.event).toEqual(delta('t1', 'Hello'));
    expect(reader.read(stored)).toBeUndefined();
  });

  it('warns of a patch or an update to a stream that has ended, and gives nothing for either', () => {
    const { logger, messages: warnings } = recordingLogger(LogLevel.Warn);
    const reader = readerWith({ logger });
    reader.read(inState(whole('message.create', 's1', delta('t1', 'Hel')), 'complete'));

    expect(reader.read(patch('s1', 's1:v1', { '/delta': 'lo' }))).toBeUndefined();
    expect(reader.read(whole('message.update', 's1', delta('t1', 'Hello'), 's1:v2'))).toBeUndefined();
    expect(warnings).toEqual([
      'EventReader.read(); passing over a patch to a stream that has ended',
      'EventReader.read(); passing over an update to a stream that has ended',
    ]);
  });

  it('lets go of the content of each stream an adapter ends, read live', async () => {
    const { live } = await channelWireOf((channel) => testAdapter(channel), textEvents('t1', 'Hel', 'lo'));
    const { logger, messages } = recordingLogger(LogLevel.Debug);
    const reader = readerWith({ logger });

    expect(readAll(reader, live)).toEqual([...textEvents('t1', 'Hel', 'lo')]);
    expect(messages.filter((message) => message.includes('letting go of its content'))).toHaveLength(1);
  });

  it('lets go of the message read longest ago once it holds more than its cap', () => {
    const { logger, messages } = recordingLogger(LogLevel.Debug);
    const reader = readerWith({ logger, maxHeld: 2 });
    reader.read(whole('message.create', 's1', delta('t1', 'a')));
    reader.read(whole('message.create', 's2', delta('t2', 'a')));
    // Reading s1 again makes s2 the one read longest ago.
    reader.read(patch('s1', 's1:v1', { '/delta': 'b' }));
    reader.read(whole('message.create', 's3', delta('t3', 'a')));

    expect(reader.read(patch('s2', 's2:v1', { '/delta': 'b' }))).toBeUndefined();
    expect(messages).toContain('EventReader.read(); passing over a patch to a message the reader does not hold');
    expect(reader.read(patch('s1', 's1:v2', { '/delta': 'c' }))?.event).toEqual(delta('t1', 'c'));
    expect(reader.read(patch('s3', 's3:v1', { '/delta': 'b' }))?.event).toEqual(delta('t3', 'b'));
  });

  it('passes over a message under another name, a delete, and a patch to a message it does not hold', async () => {
    const { live } = await channelWireOf((channel) => testAdapter(channel), textEvents('t1', 'Hel', 'lo'));
    const { logger, messages } = recordingLogger(LogLevel.Debug);
    const reader = readerWith({ logger });

    expect(reader.read(withFields(live[0], { name: 'another' }))).toBeUndefined();
    expect(reader.read(withFields(live[0], { action: 'message.delete' }))).toBeUndefined();
    expect(reader.read(withFields(live[2], {}))).toBeUndefined();
    expect(messages).toContain('EventReader.read(); passing over a patch to a message the reader does not hold');
  });

  it('warns of a patch with no version, and gives nothing for it', () => {
    const { logger, messages: warnings } = recordingLogger(LogLevel.Warn);
    const reader = readerWith({ logger });
    reader.read(whole('message.create', 's1', { type: 'text-delta', id: 't1', delta: 'Hel' }));

    expect(reader.read(withFields(patch('s1', 'v', { '/delta': 'lo' }), { version: {} }))).toBeUndefined();
    expect(warnings).toEqual(['EventReader.read(); passing over a patch with no version']);
  });

  it('reads a message with no serial as its first delivery, each time it arrives', () => {
    const reader = readerWith();
    const note = withFields(whole('message.create', 's1', { type: 'note', text: 'n' }), { serial: undefined });

    expect(reader.read(note)).toEqual({ event: { type: 'note', text: 'n' }, message: note });
    expect(reader.read(note)?.event).toEqual({ type: 'note', text: 'n' });
  });

  it.each([
    ['no name', { read: testFormat.read }, 'unable to create event reader; the format needs a name'],
    ['an empty name', { name: '', read: testFormat.read }, 'unable to create event reader; the format needs a name'],
    ['no read', { name: TEST_MESSAGE_NAME }, 'unable to create event reader; the format needs a read function'],
    [
      'a read that is not a function',
      { name: TEST_MESSAGE_NAME, read: 'read' },
      'unable to create event reader; the format needs a read function',
    ],
  ])('throws InvalidArgument for a format with %s', (_, format, message) => {
    // CAST: a format an untyped caller could pass.
    expect(() => createEventReader(format as ReadableFormat<TestEvent>)).toThrowErrorInfo({
      code: ErrorCode.InvalidArgument,
      statusCode: 400,
      message,
    });
  });
});
