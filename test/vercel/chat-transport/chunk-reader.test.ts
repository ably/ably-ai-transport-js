import type * as Ably from '@ably/pubsub-core';
import type * as AI from 'ai';
import { describe, expect, it } from 'vitest';

import { ErrorCode } from '../../../src/errors.js';
import { LogLevel } from '../../../src/logger.js';
import { ChunkReader } from '../../../src/vercel/chat-transport/chunk-reader.js';
import { VERCEL_MESSAGE_NAME } from '../../../src/vercel/codec/events.js';
import { recordingLogger, silentLogger } from '../../helper/logger.js';
import { textTurn, wireAcross, wireOf } from './fixtures.js';

/**
 * A delivery carrying a whole message under the Vercel adapter's name.
 * @param action - `message.create` or `message.update`.
 * @param serial - The message's serial.
 * @param data - What the message carries.
 * @param version - Its `version.serial`; the serial by default.
 * @returns The delivery.
 */
const whole = (
  action: 'message.create' | 'message.update',
  serial: string | undefined,
  data: unknown,
  version: string | undefined = serial,
): Ably.InboundMessage =>
  // CAST: a fixture inbound message with the fields the reader reads.
  ({ name: VERCEL_MESSAGE_NAME, action, serial, version: { serial: version }, data }) as Ably.InboundMessage;

/**
 * A `message.patch` delivery to a stream's message.
 * @param serial - The message's serial.
 * @param version - The patch's `version.serial`.
 * @param operations - The patch's operations on `data`.
 * @returns The delivery.
 */
const patch = (
  serial: string | undefined,
  version: string | undefined,
  operations: { op: string; path: string; data: unknown }[],
): Ably.InboundMessage =>
  // CAST: as above.
  ({
    name: VERCEL_MESSAGE_NAME,
    action: 'message.patch',
    serial,
    version: { serial: version },
    patches: { data: operations },
  }) as Ably.InboundMessage;

/**
 * An append of text to a field.
 * @param field - The field.
 * @param text - The text.
 * @returns The operation.
 */
const append = (field: string, text: string): { op: string; path: string; data: unknown } => ({
  op: 'append',
  path: `/${field}`,
  data: text,
});

/**
 * Read each message through one reader.
 * @param reader - The reader.
 * @param messages - The messages, in order.
 * @returns The chunks they carried.
 */
const readAll = (reader: ChunkReader, messages: Ably.InboundMessage[]): AI.UIMessageChunk[] =>
  messages.map((message) => reader.read(message)).filter((chunk) => chunk !== undefined);

const delta = (text: string, id = 't1'): AI.UIMessageChunk => ({ type: 'text-delta', id, delta: text });

const toolTurn: AI.UIMessageChunk[] = [
  { type: 'tool-input-start', toolCallId: 'c1', toolName: 'search' },
  { type: 'tool-input-delta', toolCallId: 'c1', inputTextDelta: '{"q":' },
  { type: 'tool-input-delta', toolCallId: 'c1', inputTextDelta: '"ably"}' },
  { type: 'tool-input-available', toolCallId: 'c1', toolName: 'search', input: { q: 'ably' } },
];

describe('ChunkReader', () => {
  describe('a chunk that is not a delta', () => {
    it.each<AI.UIMessageChunk>([
      { type: 'start' },
      { type: 'text-start', id: 't1' },
      { type: 'finish' },
      { type: 'data-weather', data: { city: 'London' } },
    ])('hands on %o whole', (chunk) => {
      const reader = new ChunkReader(silentLogger);

      expect(reader.read(whole('message.create', 's1', chunk))).toEqual(chunk);
    });

    it('hands on the same chunk again from another delivery of its message, as it remembers none', () => {
      const reader = new ChunkReader(silentLogger);
      const message = whole('message.create', 's1', { type: 'finish' });

      expect(readAll(reader, [message, message])).toEqual([{ type: 'finish' }, { type: 'finish' }]);
    });

    it('gives nothing for a user-message', () => {
      const prompt: AI.UIMessage = { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] };
      const reader = new ChunkReader(silentLogger);

      expect(reader.read(whole('message.create', 's1', { type: 'user-message', message: prompt }))).toBeUndefined();
    });
  });

  describe('what is not the adapter’s', () => {
    it('gives nothing for a message under another name, whatever it carries', () => {
      const reader = new ChunkReader(silentLogger);
      // CAST: a publish of the application's own on the shared channel.
      const foreign = { ...whole('message.create', 's1', 'not a chunk'), name: 'cancel' } as Ably.InboundMessage;

      expect(reader.read(foreign)).toBeUndefined();
    });

    it('gives nothing for a delete, even of a stream it holds', () => {
      const reader = new ChunkReader(silentLogger);
      reader.read(whole('message.create', 's1', delta('Hel')));
      // CAST: as above.
      const deleted = {
        ...whole('message.update', 's1', delta('Hel'), 's1:v1'),
        action: 'message.delete',
      } as Ably.InboundMessage;

      expect(reader.read(deleted)).toBeUndefined();
      expect(reader.read(patch('s1', 's1:v2', [append('delta', 'lo')]))).toEqual(delta('lo'));
    });
  });

  describe('a message that is not a chunk', () => {
    it.each<[string, unknown]>([
      ['a string', 'not a chunk'],
      // eslint-disable-next-line unicorn/no-null -- a channel can carry null data
      ['null', null],
      ['an object with no type', { delta: 'Hel' }],
      ['an object whose type is not a string', { type: 7 }],
    ])('throws MessageDecodeFailed for %s', (_name, data) => {
      const reader = new ChunkReader(silentLogger);

      for (const action of ['message.create', 'message.update'] as const) {
        expect(() => reader.read(whole(action, 's1', data))).toThrowErrorInfo({
          code: ErrorCode.MessageDecodeFailed,
          statusCode: 500,
          message: 'unable to read message; its data is not a chunk',
        });
      }
    });
  });

  describe('a stream read live', () => {
    it('hands on the first delta whole, then each patch’s text as a delta of its own', async () => {
      const chunks = textTurn('t1', ['Hel', 'lo', ' there']);
      const { live } = await wireOf(chunks);

      expect(readAll(new ChunkReader(silentLogger), live)).toEqual(chunks);
    });

    it('streams reasoning the same way', async () => {
      const chunks: AI.UIMessageChunk[] = [
        { type: 'reasoning-start', id: 'r1' },
        { type: 'reasoning-delta', id: 'r1', delta: 'Think' },
        { type: 'reasoning-delta', id: 'r1', delta: 'ing' },
        { type: 'reasoning-end', id: 'r1' },
      ];

      const { live } = await wireOf(chunks);
      expect(readAll(new ChunkReader(silentLogger), live)).toEqual(chunks);
    });

    it('streams tool input through its inputTextDelta', async () => {
      const { live } = await wireOf(toolTurn);
      expect(readAll(new ChunkReader(silentLogger), live)).toEqual(toolTurn);
    });

    it('keeps the first delta’s other fields on the deltas the patches carry', () => {
      const reader = new ChunkReader(silentLogger);
      const first: AI.UIMessageChunk = {
        type: 'text-delta',
        id: 't1',
        delta: 'Hel',
        providerMetadata: { p: { k: 1 } },
      };
      reader.read(whole('message.create', 's1', first));

      expect(reader.read(patch('s1', 's1:v1', [append('delta', 'lo')]))).toEqual({ ...first, delta: 'lo' });
    });

    it('joins the appends of one patch into one delta', () => {
      const reader = new ChunkReader(silentLogger);
      reader.read(whole('message.create', 's1', delta('Hel')));

      expect(reader.read(patch('s1', 's1:v1', [append('delta', 'lo'), append('delta', ' there')]))).toEqual(
        delta('lo there'),
      );
    });

    it('follows two streams at once, each on its own message', () => {
      const reader = new ChunkReader(silentLogger);
      reader.read(whole('message.create', 's1', delta('a', 't1')));
      reader.read(whole('message.create', 's2', delta('x', 't2')));

      expect(reader.read(patch('s2', 's2:v1', [append('delta', 'y')]))).toEqual(delta('y', 't2'));
      expect(reader.read(patch('s1', 's1:v1', [append('delta', 'b')]))).toEqual(delta('b', 't1'));
    });

    it('takes a first delta with no text as an empty one, and appends to it', () => {
      const reader = new ChunkReader(silentLogger);
      // CAST: a delta chunk missing its text, as a malformed publish could carry.
      const bare = { type: 'text-delta', id: 't1' } as AI.UIMessageChunk;

      expect(reader.read(whole('message.create', 's1', bare))).toEqual(bare);
      expect(reader.read(patch('s1', 's1:v1', [append('delta', 'Hi')]))).toEqual({ ...bare, delta: 'Hi' });
      expect(reader.read(whole('message.update', 's1', delta('Hi there'), 's1:v2'))).toEqual(delta(' there'));
    });

    it('gives nothing for a patch that appends no text, and drops a replay of it', () => {
      const reader = new ChunkReader(silentLogger);
      reader.read(whole('message.create', 's1', delta('Hel')));

      expect(reader.read(patch('s1', 's1:v1', []))).toBeUndefined();
      expect(reader.read(patch('s1', 's1:v1', [append('delta', 'lo')]))).toBeUndefined();
      expect(reader.read(patch('s1', 's1:v2', [append('delta', 'lo')]))).toEqual(delta('lo'));
    });

    it('gives nothing for a patch that carries no operations at all', () => {
      const reader = new ChunkReader(silentLogger);
      reader.read(whole('message.create', 's1', delta('Hel')));
      // CAST: a patch delivery with no `patches`.
      const empty = { ...patch('s1', 's1:v1', []), patches: undefined } as Ably.InboundMessage;

      expect(reader.read(empty)).toBeUndefined();
    });
  });

  describe('a patch it cannot follow', () => {
    it('gives nothing for a patch to a message it does not hold', () => {
      const reader = new ChunkReader(silentLogger);

      expect(reader.read(patch('s9', 's9:v1', [append('delta', 'lo')]))).toBeUndefined();
    });

    it('gives nothing for a patch with no serial', () => {
      const reader = new ChunkReader(silentLogger);
      reader.read(whole('message.create', 's1', delta('Hel')));

      expect(reader.read(patch(undefined, 's1:v1', [append('delta', 'lo')]))).toBeUndefined();
    });

    it('gives nothing for a patch with no version, and reads the next one', () => {
      const reader = new ChunkReader(silentLogger);
      reader.read(whole('message.create', 's1', delta('Hel')));

      expect(reader.read(patch('s1', undefined, [append('delta', 'lo')]))).toBeUndefined();
      expect(reader.read(patch('s1', 's1:v1', [append('delta', 'lo')]))).toEqual(delta('lo'));
    });

    it.each<[string, { op: string; path: string; data: unknown }]>([
      ['an operation that is not an append', { op: 'replace', path: '/delta', data: 'lo' }],
      ['an append to another field', append('id', 'x')],
      ['an append of what is not text', { op: 'append', path: '/delta', data: 7 }],
    ])('throws MessageDecodeFailed for %s, and reads nothing of the patch', (_name, operation) => {
      const reader = new ChunkReader(silentLogger);
      reader.read(whole('message.create', 's1', delta('Hel')));

      expect(() => reader.read(patch('s1', 's1:v1', [append('delta', 'lo'), operation]))).toThrowErrorInfo({
        code: ErrorCode.MessageDecodeFailed,
        statusCode: 500,
        message: 'unable to read message; a patch to stream s1 does not append to its text',
      });
      expect(reader.read(whole('message.update', 's1', delta('Hello'), 's1:v1'))).toEqual(delta('lo'));
    });

    it('throws for an append to a tool input stream’s delta field, which it does not stream through', () => {
      const reader = new ChunkReader(silentLogger);
      reader.read(whole('message.create', 's1', { type: 'tool-input-delta', toolCallId: 'c1', inputTextDelta: '{' }));

      expect(() => reader.read(patch('s1', 's1:v1', [append('delta', 'x')]))).toThrowErrorInfoWithCode(
        ErrorCode.MessageDecodeFailed,
      );
    });
  });

  describe('a stream delivered whole', () => {
    it('reads history as one delta per stream, carrying all its text', async () => {
      const { stored } = await wireOf(textTurn('t1', ['Hel', 'lo']));
      const reader = new ChunkReader(silentLogger);

      expect(readAll(reader, stored)).toEqual(textTurn('t1', ['Hello']));
    });

    it('reads a tool input stream from history as one delta', async () => {
      const { stored } = await wireOf(toolTurn);
      expect(readAll(new ChunkReader(silentLogger), stored)).toEqual([
        toolTurn[0],
        { type: 'tool-input-delta', toolCallId: 'c1', inputTextDelta: '{"q":"ably"}' },
        toolTurn[3],
      ]);
    });

    it('hands a late joiner, whose first delivery is an update, the text so far, then each patch', () => {
      const reader = new ChunkReader(silentLogger);

      expect(
        readAll(reader, [
          whole('message.update', 's1', delta('Hello'), 's1:v2'),
          patch('s1', 's1:v2', [append('delta', ' again')]),
          patch('s1', 's1:v3', [append('delta', ' there')]),
        ]),
      ).toEqual([delta('Hello'), delta(' there')]);
    });

    it('hands on only the text a repair adds, and drops the patches it covers', () => {
      const reader = new ChunkReader(silentLogger);

      expect(
        readAll(reader, [
          whole('message.create', 's1', delta('Hel')),
          patch('s1', 's1:v1', [append('delta', 'lo')]),
          whole('message.update', 's1', delta('Hello there'), 's1:v3'),
          patch('s1', 's1:v2', [append('delta', ' there')]),
          patch('s1', 's1:v4', [append('delta', '!')]),
        ]),
      ).toEqual([delta('Hel'), delta('lo'), delta(' there'), delta('!')]);
    });

    it('gives nothing for an update of a version it has read, or one that adds no text', () => {
      const reader = new ChunkReader(silentLogger);
      reader.read(whole('message.create', 's1', delta('Hel')));
      reader.read(patch('s1', 's1:v1', [append('delta', 'lo')]));

      expect(reader.read(whole('message.update', 's1', delta('Hello'), 's1:v1'))).toBeUndefined();
      expect(reader.read(whole('message.update', 's1', delta('Hello'), 's1:v2'))).toBeUndefined();
      expect(reader.read(patch('s1', 's1:v2', [append('delta', '!')]))).toBeUndefined();
    });

    it('warns of an update that replaces text it handed on, gives nothing for it, and carries on from its text', () => {
      const { logger, messages: warnings } = recordingLogger(LogLevel.Warn);
      const reader = new ChunkReader(logger);
      reader.read(whole('message.create', 's1', delta('Hello')));

      expect(reader.read(whole('message.update', 's1', delta('Howdy'), 's1:v1'))).toBeUndefined();
      expect(warnings).toEqual(['EventReader.read(); an update replaced text already handed on']);
      expect(reader.read(whole('message.update', 's1', delta('Howdy there'), 's1:v2'))).toEqual(delta(' there'));
    });

    it('drops what live delivery carries that history already held', async () => {
      const wire = await wireOf(textTurn('t1', ['Hel', 'lo', ' there']));
      const { stored: history } = await wireOf(textTurn('t1', ['Hel', 'lo']).slice(0, 4));
      const reader = new ChunkReader(silentLogger);

      expect(readAll(reader, [...history, ...wire.live.slice(2)])).toEqual([
        { type: 'start' },
        { type: 'text-start', id: 't1' },
        delta('Hello'),
        delta(' there'),
        { type: 'text-end', id: 't1' },
        { type: 'finish' },
      ]);
    });

    it('reads history then live delivery after it as the turn the agent wrote', async () => {
      const chunks = textTurn('t1', ['Hel', 'lo', ' there', '!']);
      const wire = await wireAcross(chunks.slice(0, 4), chunks.slice(4));

      expect(readAll(new ChunkReader(silentLogger), [...wire.stored, ...wire.live])).toEqual([
        { type: 'start' },
        { type: 'text-start', id: 't1' },
        delta('Hello'),
        delta(' there'),
        delta('!'),
        { type: 'text-end', id: 't1' },
        { type: 'finish' },
      ]);
    });

    it('hands on the text of a delta with no serial as it stands, and follows nothing for it', () => {
      const reader = new ChunkReader(silentLogger);

      const message = whole('message.update', undefined, delta('Hello'));

      expect(readAll(reader, [message, message])).toEqual([delta('Hello'), delta('Hello')]);
    });

    it('takes a message with no version as at its own serial', () => {
      const reader = new ChunkReader(silentLogger);
      reader.read({ ...whole('message.create', 's1', delta('Hel')), version: {} });

      expect(reader.read({ ...whole('message.update', 's1', delta('Hello')), version: {} })).toBeUndefined();
      expect(reader.read(patch('s1', 's1:v1', [append('delta', 'lo')]))).toEqual(delta('lo'));
    });
  });

  describe('the chunk that ends a stream', () => {
    it.each<[string, AI.UIMessageChunk, AI.UIMessageChunk]>([
      ['text-end', delta('Hel'), { type: 'text-end', id: 't1' }],
      ['reasoning-end', { type: 'reasoning-delta', id: 't1', delta: 'Hel' }, { type: 'reasoning-end', id: 't1' }],
      [
        'tool-input-available',
        { type: 'tool-input-delta', toolCallId: 't1', inputTextDelta: 'Hel' },
        { type: 'tool-input-available', toolCallId: 't1', toolName: 'search', input: {} },
      ],
      [
        'tool-input-error',
        { type: 'tool-input-delta', toolCallId: 't1', inputTextDelta: 'Hel' },
        { type: 'tool-input-error', toolCallId: 't1', toolName: 'search', input: {}, errorText: 'bad input' },
      ],
    ])('%s forgets the stream, so a later copy of its message reads whole again', (_name, opener, closer) => {
      const reader = new ChunkReader(silentLogger);
      const message = whole('message.create', 's1', opener);
      reader.read(message);

      expect(reader.read(whole('message.create', 's2', closer))).toEqual(closer);
      expect(reader.read(patch('s1', 's1:v1', [append('delta', 'lo')]))).toBeUndefined();
      expect(reader.read(message)).toEqual(opener);
    });

    it('forgets only the stream of its own kind and id', () => {
      const reader = new ChunkReader(silentLogger);
      reader.read(whole('message.create', 's1', delta('a', 't1')));
      reader.read(whole('message.create', 's2', delta('x', 't2')));
      reader.read(whole('message.create', 's3', { type: 'reasoning-delta', id: 't1', delta: 'r' }));

      reader.read(whole('message.create', 's4', { type: 'text-end', id: 't2' }));

      expect(reader.read(patch('s1', 's1:v1', [append('delta', 'b')]))).toEqual(delta('b', 't1'));
      expect(reader.read(patch('s3', 's3:v1', [append('delta', 's')]))).toEqual({
        type: 'reasoning-delta',
        id: 't1',
        delta: 's',
      });
      expect(reader.read(patch('s2', 's2:v1', [append('delta', 'y')]))).toBeUndefined();
    });
  });
});
