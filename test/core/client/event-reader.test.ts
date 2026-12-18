import type * as Ably from '@ably/pubsub-core';
import { describe, expect, it } from 'vitest';

import { createEventReader, type EventReader, type EventReaderOptions } from '../../../src/core/client/event-reader.js';
import { ErrorCode } from '../../../src/errors.js';
import { LogLevel } from '../../../src/logger.js';
import { recordingLogger } from '../../helper/logger.js';
import { TEST_MESSAGE_NAME, testAdapter, type TestEvent, textEvents } from '../../helper/test-codec.js';
import { channelWireOf } from '../../helper/wire.js';

const readerWith = (options?: EventReaderOptions): EventReader<TestEvent> =>
  createEventReader<TestEvent>(TEST_MESSAGE_NAME, options);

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
 * A fixture patch that appends text at paths of a message's data.
 * @param serial - The message's serial.
 * @param version - The patch's version.
 * @param appends - The text to append, by JSON Pointer path.
 * @returns The delivery.
 */
const patch = (serial: string, version: string, appends: Record<string, string>): Ably.InboundMessage =>
  // CAST: as above.
  ({
    name: TEST_MESSAGE_NAME,
    action: 'message.patch',
    serial,
    version: { serial: version },
    patches: { data: Object.entries(appends).map(([path, data]) => ({ op: 'append', path, data })) },
  }) as Ably.InboundMessage;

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
    const reader = readerWith();
    reader.read(whole('message.create', 's1', delta('t1', 'Hel')));

    expect(() => reader.read(patch('s1', 's1:v1', { '/missing': 'x' }))).toThrowErrorInfo({
      code: ErrorCode.MessageDecodeFailed,
      cause: { code: 40013, statusCode: 400 },
    });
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

  it('passes over a delivery at or before the version it has read, so history can overlap live delivery', async () => {
    const { live } = await channelWireOf((channel) => testAdapter(channel), textEvents('t1', 'Hel', 'lo'));
    const reader = readerWith();

    expect(readAll(reader, live)).toEqual(textEvents('t1', 'Hel', 'lo'));
    expect(readAll(reader, live)).toEqual([]);
  });

  it('follows text appended at a nested path, with a key the path escapes', () => {
    const reader = createEventReader<object>(TEST_MESSAGE_NAME);
    const opened = { type: 'block', delta: { 'a/b': 'Hel' }, parts: [{ text: 'x' }] };

    expect(
      readAll(reader, [
        whole('message.create', 's1', opened),
        patch('s1', 's1:v1', { '/delta/a~1b': 'lo' }),
        patch('s1', 's1:v2', { '/parts/0/text': 'yz' }),
        whole('message.update', 's1', { ...opened, delta: { 'a/b': 'Hello!' }, parts: [{ text: 'xyz' }] }, 's1:v3'),
      ]),
    ).toEqual([
      opened,
      // The reader learns where a stream's text is from the appends it reads.
      { ...opened, delta: { 'a/b': 'lo' }, parts: [{ text: 'x' }] },
      { ...opened, delta: { 'a/b': '' }, parts: [{ text: 'yz' }] },
      { ...opened, delta: { 'a/b': '!' }, parts: [{ text: '' }] },
    ]);
  });

  it('follows two fields a stream appends to, each delta carrying only what its delivery added to either', () => {
    const reader = createEventReader<object>(TEST_MESSAGE_NAME);

    expect(
      readAll(reader, [
        whole('message.create', 's1', { type: 'both', text: 'a', notes: 'x' }),
        patch('s1', 's1:v1', { '/text': 'b', '/notes': 'y' }),
        whole('message.update', 's1', { type: 'both', text: 'abc', notes: 'xyz' }, 's1:v2'),
        patch('s1', 's1:v3', { '/text': 'd' }),
      ]),
    ).toEqual([
      { type: 'both', text: 'a', notes: 'x' },
      { type: 'both', text: 'b', notes: 'y' },
      { type: 'both', text: 'c', notes: 'z' },
      { type: 'both', text: 'd', notes: '' },
    ]);
  });

  it('gives nothing for an update or a patch that adds no text', () => {
    const reader = readerWith();
    reader.read(whole('message.create', 's1', { type: 'text-delta', id: 't1', delta: 'Hel' }));

    expect(
      reader.read(whole('message.update', 's1', { type: 'text-delta', id: 't1', delta: 'Hel' }, 's1:v1')),
    ).toBeUndefined();
    expect(reader.read(patch('s1', 's1:v2', { '/delta': '' }))).toBeUndefined();
    expect(reader.read(patch('s1', 's1:v3', {}))).toBeUndefined();
  });

  it.each([
    ['replaces text', { type: 'text-delta', id: 't1', delta: 'Howdy' }],
    ['changes another field', { type: 'text-delta', id: 't2', delta: 'Hello' }],
    ['adds a field', { type: 'text-delta', id: 't1', delta: 'Hello', more: true }],
    ['takes a field away', { type: 'text-delta', delta: 'Hello' }],
  ])('warns of an update that %s, gives nothing for it, and carries on from what it holds', (_, data) => {
    const { logger, messages: warnings } = recordingLogger(LogLevel.Warn);
    const reader = readerWith({ logger });
    reader.read(whole('message.create', 's1', { type: 'text-delta', id: 't1', delta: 'Hello' }));

    expect(reader.read(whole('message.update', 's1', data, 's1:v1'))).toBeUndefined();
    expect(warnings).toEqual(['EventReader.read(); an update changed more than the text a stream appends']);
    expect(reader.read(patch('s1', 's1:v2', { '/delta': '!' }))?.event).toEqual({ ...data, delta: '!' });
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

  it('hands on a message with no serial as it is, each time it arrives', () => {
    const reader = readerWith();
    const note = withFields(whole('message.create', 's1', { type: 'note', text: 'n' }), { serial: undefined });

    expect(reader.read(note)).toEqual({ event: { type: 'note', text: 'n' }, message: note });
    expect(reader.read(note)?.event).toEqual({ type: 'note', text: 'n' });
  });

  it('throws MessageDecodeFailed for a message of the adapter’s that holds no object', () => {
    expect(() => readerWith().read(whole('message.create', 's1', 'not an event'))).toThrowErrorInfo({
      code: ErrorCode.MessageDecodeFailed,
      statusCode: 500,
      message: 'unable to read message; its data is not an object',
    });
  });

  it.each([
    ['appends where the message holds no string', { op: 'append', path: '/id/x', data: 'x' }],
    ['appends to a value that is not a string', { op: 'append', path: '/count', data: 'x' }],
    ['appends something other than text', { op: 'append', path: '/delta', data: 1 }],
    ['sets a field', { op: 'set', path: '/delta', data: 'x' }],
    ['names no path', { op: 'append', data: 'x' }],
  ])('throws MessageDecodeFailed for a patch that %s', (_, operation) => {
    const reader = readerWith();
    reader.read(whole('message.create', 's1', { type: 'text-delta', id: 't1', delta: 'Hel', count: 1 }));

    expect(() =>
      reader.read(withFields(patch('s1', 's1:v1', {}), { patches: { data: [operation] } })),
    ).toThrowErrorInfo({
      code: ErrorCode.MessageDecodeFailed,
      statusCode: 500,
      message: 'unable to read message; a patch to message s1 does not append to a string it holds',
    });
  });
});
