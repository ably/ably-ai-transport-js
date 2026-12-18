import type * as Ably from '@ably/pubsub-core';
import type * as AI from 'ai';
import { describe, expect, it } from 'vitest';

import type { ChannelWriter } from '../../../src/core/adapter/index.js';
import { ErrorCode } from '../../../src/errors.js';
import { vercelAdapter } from '../../../src/vercel/adapter.js';
import { VERCEL_MESSAGE_NAME } from '../../../src/vercel/codec/events.js';
import { vercelFormat } from '../../../src/vercel/format.js';
import type { VercelEvent } from '../../../src/vercel/index.js';
import { createMockChannel } from '../../helper/mock-channel.js';
import { streamOf } from '../../helper/streams.js';
import { foldWithProviderReducer } from '../../helper/ui-message-fold.js';
import {
  asWholeUpdates,
  deliveriesThrough,
  eventsRead,
  historyOf,
  writesNamed,
  writtenThrough,
} from '../../helper/wire.js';

/** The stream `toUIMessageStream` gives for a turn that calls a tool, then answers. */
const turn: VercelEvent[] = [
  { type: 'start', messageId: 'msg_1' },
  { type: 'start-step' },
  { type: 'tool-input-start', toolCallId: 'call_1', toolName: 'weather' },
  { type: 'tool-input-delta', toolCallId: 'call_1', inputTextDelta: '{"city":' },
  { type: 'tool-input-delta', toolCallId: 'call_1', inputTextDelta: '"London"}' },
  { type: 'tool-input-available', toolCallId: 'call_1', toolName: 'weather', input: { city: 'London' } },
  { type: 'tool-output-available', toolCallId: 'call_1', output: { temp: 21 } },
  { type: 'text-start', id: 'txt_1' },
  { type: 'text-delta', id: 'txt_1', delta: 'It is 21°C' },
  { type: 'text-delta', id: 'txt_1', delta: ' in London.' },
  { type: 'text-end', id: 'txt_1' },
  { type: 'finish-step' },
  { type: 'finish', finishReason: 'stop' },
];

/**
 * The Vercel adapter over a channel, as the wire helpers take it.
 * @param channel - The channel.
 * @returns The adapter.
 */
const adapterOn = (channel: ChannelWriter) => vercelAdapter(channel);

const written = async (events: VercelEvent[]) => writtenThrough(adapterOn, events);

const { publish, open, patch, close, ended } = writesNamed(VERCEL_MESSAGE_NAME);

/** One of each chunk that travels whole and is missing from the turn. */
const wholeChunks: VercelEvent[] = [
  { type: 'reasoning-start', id: 'r1' },
  { type: 'tool-output-error', toolCallId: 'c1', errorText: 'failed' },
  { type: 'tool-output-denied', toolCallId: 'c1' },
  { type: 'tool-approval-request', approvalId: 'a1', toolCallId: 'c1' },
  { type: 'tool-approval-response', approvalId: 'a1', approved: true },
  { type: 'source-url', sourceId: 's1', url: 'https://example.com' },
  { type: 'source-document', sourceId: 's2', mediaType: 'text/plain', title: 'doc' },
  { type: 'file', url: 'https://example.com/a.png', mediaType: 'image/png' },
  { type: 'reasoning-file', url: 'https://example.com/r.png', mediaType: 'image/png' },
  { type: 'custom', kind: 'acme.ping' },
  { type: 'reset-step' },
  { type: 'steering-message', id: 'm1', parts: [{ type: 'text', text: 'use Paris, Texas' }] },
  { type: 'message-metadata', messageMetadata: { tokens: 3 } },
  { type: 'error', errorText: 'boom' },
  { type: 'abort', reason: 'user' },
  { type: 'data-weather', id: 'w1', data: { temp: 21 } },
  { type: 'user-message', message: { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] } },
];

const chunksOf = (deliveries: Ably.InboundMessage[]): VercelEvent[] => eventsRead(deliveries, vercelFormat);

/**
 * What a live subscriber reads for chunks written through the adapter.
 * @param chunks - The chunks, in order.
 * @returns The chunks read, in order.
 */
const roundTrip = async (chunks: VercelEvent[]): Promise<VercelEvent[]> =>
  chunksOf(await deliveriesThrough(adapterOn, chunks));

/**
 * A delta of one stream, for the tests of the adapter's operations.
 * @param text - The delta's text.
 * @returns The event.
 */
const streamedDelta = (text: string): VercelEvent => ({ type: 'text-delta', id: 't1', delta: text });

describe('the Vercel agent adapter', () => {
  describe('what each event becomes', () => {
    it('turns a turn into one write per chunk, streaming the tool input and the text, and closes each stream', async () => {
      const { channel, serials } = await written(turn);
      // A plain publish carries the whole chunk as the message data; a
      // stream's first delta opens a message, and a later one appends its
      // text to it.
      expect(channel.writes).toEqual([
        publish('serial-1', turn[0]),
        publish('serial-2', turn[1]),
        publish('serial-3', turn[2]),
        open('serial-4', turn[3]),
        patch('serial-4', '/inputTextDelta', '"London"}'),
        ended('serial-4'),
        close('serial-4'),
        publish('serial-5', turn[5]),
        publish('serial-6', turn[6]),
        publish('serial-7', turn[7]),
        open('serial-8', turn[8]),
        patch('serial-8', '/delta', ' in London.'),
        ended('serial-8'),
        close('serial-8'),
        publish('serial-9', turn[10]),
        publish('serial-10', turn[11]),
        publish('serial-11', turn[12]),
      ]);
      expect(serials).toEqual([
        'serial-1',
        'serial-2',
        'serial-3',
        'serial-4',
        'serial-4',
        'serial-5',
        'serial-6',
        'serial-7',
        'serial-8',
        'serial-8',
        'serial-9',
        'serial-10',
        'serial-11',
      ]);
    });

    it('opens no stream with a start chunk, so only the deltas share a message', async () => {
      const { channel } = await written([
        { type: 'text-start', id: 'txt_1' },
        { type: 'text-delta', id: 'txt_1', delta: 'hi' },
      ]);
      expect(channel.writes).toEqual([
        publish('serial-1', { type: 'text-start', id: 'txt_1' }),
        open('serial-2', { type: 'text-delta', id: 'txt_1', delta: 'hi' }),
      ]);
    });

    it('carries each chunk that does not stream whole as the message data, with no extras', async () => {
      const chunks = [...turn, ...wholeChunks].filter((e) => !e.type.endsWith('-delta'));
      const { channel, serials } = await written(chunks);
      expect(channel.writes).toEqual(chunks.map((chunk, i) => publish(`serial-${String(i + 1)}`, chunk)));
      expect(serials).toEqual(chunks.map((_, i) => `serial-${String(i + 1)}`));
    });

    it('appends a text or reasoning delta to its stream’s delta, keyed by the stream id', async () => {
      const { channel, serials } = await written([
        { type: 'text-delta', id: 'txt_1', delta: 'hi' },
        { type: 'reasoning-delta', id: 'r1', delta: 'hmm' },
        { type: 'text-delta', id: 'txt_1', delta: ' there' },
        { type: 'reasoning-delta', id: 'r1', delta: ', well' },
      ]);
      expect(channel.writes).toEqual([
        open('serial-1', { type: 'text-delta', id: 'txt_1', delta: 'hi' }),
        open('serial-2', { type: 'reasoning-delta', id: 'r1', delta: 'hmm' }),
        patch('serial-1', '/delta', ' there'),
        patch('serial-2', '/delta', ', well'),
      ]);
      expect(serials).toEqual(['serial-1', 'serial-2', 'serial-1', 'serial-2']);
    });

    it('appends a tool input delta to its inputTextDelta, keyed by the tool call id', async () => {
      const { channel, serials } = await written([
        { type: 'tool-input-delta', toolCallId: 'call_1', inputTextDelta: '{"a":' },
        { type: 'tool-input-delta', toolCallId: 'call_2', inputTextDelta: '{"b":' },
        { type: 'tool-input-delta', toolCallId: 'call_1', inputTextDelta: '1}' },
      ]);
      expect(channel.writes).toEqual([
        open('serial-1', { type: 'tool-input-delta', toolCallId: 'call_1', inputTextDelta: '{"a":' }),
        open('serial-2', { type: 'tool-input-delta', toolCallId: 'call_2', inputTextDelta: '{"b":' }),
        patch('serial-1', '/inputTextDelta', '1}'),
      ]);
      expect(serials).toEqual(['serial-1', 'serial-2', 'serial-1']);
    });

    it('carries a delta’s nested field as an object in the message data', async () => {
      const delta: VercelEvent = {
        type: 'text-delta',
        id: 'txt_1',
        delta: 'hi',
        providerMetadata: { openai: { itemId: 'msg_1' } },
      };
      const { channel } = await written([delta]);
      expect(channel.writes).toEqual([open('serial-1', delta)]);
    });

    it('carries a plain publish’s nested field as an object in the message data', async () => {
      const chunk: VercelEvent = {
        type: 'tool-input-available',
        toolCallId: 'call_1',
        toolName: 'weather',
        input: { city: 'London' },
      };
      const { channel } = await written([chunk]);
      expect(channel.writes).toEqual([publish('serial-1', chunk)]);
    });

    it('publishes tool-input-available whole with no stream open, as the SDK emits it when tool input is not streamed', async () => {
      const chunk: VercelEvent = { type: 'tool-input-available', toolCallId: 'call_9', toolName: 't', input: {} };
      const { channel } = await written([chunk]);
      expect(channel.writes).toEqual([publish('serial-1', chunk)]);
    });

    it('ends a stream with its end chunk: closes the stream’s message, then publishes the chunk whole', async () => {
      const streams: [VercelEvent, VercelEvent][] = [
        [
          { type: 'text-delta', id: 'txt_1', delta: 'hi' },
          { type: 'text-end', id: 'txt_1' },
        ],
        [
          { type: 'reasoning-delta', id: 'r1', delta: 'hmm' },
          { type: 'reasoning-end', id: 'r1' },
        ],
        [
          { type: 'tool-input-delta', toolCallId: 'call_1', inputTextDelta: '{}' },
          { type: 'tool-input-available', toolCallId: 'call_1', toolName: 'weather', input: {} },
        ],
        [
          { type: 'tool-input-delta', toolCallId: 'call_2', inputTextDelta: '{' },
          { type: 'tool-input-error', toolCallId: 'call_2', toolName: 't', input: {}, errorText: 'bad' },
        ],
      ];
      for (const [delta, end] of streams) {
        const { channel } = await written([delta, end, delta]);
        expect(channel.writes).toEqual([
          open('serial-1', delta),
          ended('serial-1'),
          close('serial-1'),
          publish('serial-2', end),
          open('serial-3', delta),
        ]);
      }
    });

    it('starts a stream afresh with its start chunk: one cut off before its end is closed, and the next deltas open a message of their own', async () => {
      const streams: [VercelEvent, VercelEvent][] = [
        [
          { type: 'text-start', id: '0' },
          { type: 'text-delta', id: '0', delta: 'hi' },
        ],
        [
          { type: 'reasoning-start', id: '0' },
          { type: 'reasoning-delta', id: '0', delta: 'hmm' },
        ],
        [
          { type: 'tool-input-start', toolCallId: 'call_1', toolName: 'weather' },
          { type: 'tool-input-delta', toolCallId: 'call_1', inputTextDelta: '{}' },
        ],
      ];
      for (const [start, delta] of streams) {
        const { channel } = await written([delta, start, delta]);
        expect(channel.writes).toEqual([
          open('serial-1', delta),
          ended('serial-1', 'aborted'),
          close('serial-1'),
          publish('serial-2', start),
          open('serial-3', delta),
        ]);
      }
    });

    it('publishes a data part whole as the message data, ephemeral when transient', async () => {
      const kept: VercelEvent = { type: 'data-weather', id: 'w1', data: { temp: 21 } };
      const transient: VercelEvent = { type: 'data-progress', data: 0.5, transient: true };
      const { channel } = await written([kept, transient]);
      expect(channel.writes).toEqual([publish('serial-1', kept), publish('serial-2', transient, { ephemeral: true })]);
    });

    it('publishes a user message as the message data', async () => {
      const message: AI.UIMessage = { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] };
      const { channel } = await written([{ type: 'user-message', message }]);
      expect(channel.writes).toEqual([publish('serial-1', { type: 'user-message', message })]);
    });

    it('rejects a chunk type outside the union with InvalidArgument, writes nothing and keeps running', async () => {
      const channel = createMockChannel();
      const adapter = vercelAdapter(channel);
      // CAST: an event outside the union, to exercise the unlisted-type path.
      const rogue = { type: 'not-a-chunk' } as unknown as VercelEvent;
      await expect(adapter.send(rogue)).rejects.toBeErrorInfo({
        code: ErrorCode.InvalidArgument,
        message: "unable to send; unknown type 'not-a-chunk'",
      });
      expect(channel.writes).toEqual([]);
      await expect(adapter.send({ type: 'start-step' })).resolves.toEqual({ serial: 'serial-1' });
    });
  });

  describe('on the wire', () => {
    it('round-trips a turn chunk for chunk', async () => {
      expect(await roundTrip(turn)).toStrictEqual(turn);
    });

    it('round-trips the chunks that travel whole', async () => {
      const chunks: VercelEvent[] = [
        { type: 'reasoning-start', id: 'r1' },
        { type: 'reasoning-delta', id: 'r1', delta: 'thinking' },
        { type: 'reasoning-end', id: 'r1' },
        { type: 'tool-input-error', toolCallId: 'c1', toolName: 't', input: {}, errorText: 'bad' },
        { type: 'tool-output-error', toolCallId: 'c1', errorText: 'failed' },
        { type: 'tool-output-denied', toolCallId: 'c1' },
        { type: 'tool-approval-request', approvalId: 'a1', toolCallId: 'c1' },
        { type: 'tool-approval-response', approvalId: 'a1', approved: true },
        { type: 'source-url', sourceId: 's1', url: 'https://example.com' },
        { type: 'source-document', sourceId: 's2', mediaType: 'text/plain', title: 'doc' },
        { type: 'file', url: 'https://example.com/a.png', mediaType: 'image/png' },
        { type: 'reasoning-file', url: 'https://example.com/r.png', mediaType: 'image/png' },
        { type: 'custom', kind: 'acme.ping' },
        { type: 'reset-step' },
        { type: 'steering-message', id: 'm1', parts: [{ type: 'text', text: 'use Paris, Texas' }] },
        { type: 'message-metadata', messageMetadata: { tokens: 3 } },
        { type: 'error', errorText: 'boom' },
        { type: 'abort', reason: 'user' },
        { type: 'data-weather', id: 'w1', data: { temp: 21 } },
      ];
      expect(await roundTrip(chunks)).toStrictEqual(chunks);
    });

    it('reads a stream that reuses the id of one cut off before its end back from history on a message of its own', async () => {
      const chunks: VercelEvent[] = [
        { type: 'text-start', id: '0' },
        { type: 'text-delta', id: '0', delta: 'cut' },
        { type: 'text-start', id: '0' },
        { type: 'text-delta', id: '0', delta: 'It is 21°C' },
        { type: 'text-end', id: '0' },
      ];
      expect(chunksOf(historyOf(await deliveriesThrough(adapterOn, chunks)))).toStrictEqual(chunks);
    });

    it('reads back history as the sequence the agent produced, with each stream’s deltas joined', async () => {
      const decoded = chunksOf(historyOf(await deliveriesThrough(adapterOn, turn)));
      expect(decoded).toStrictEqual([
        { type: 'start', messageId: 'msg_1' },
        { type: 'start-step' },
        { type: 'tool-input-start', toolCallId: 'call_1', toolName: 'weather' },
        { type: 'tool-input-delta', toolCallId: 'call_1', inputTextDelta: '{"city":"London"}' },
        { type: 'tool-input-available', toolCallId: 'call_1', toolName: 'weather', input: { city: 'London' } },
        { type: 'tool-output-available', toolCallId: 'call_1', output: { temp: 21 } },
        { type: 'text-start', id: 'txt_1' },
        { type: 'text-delta', id: 'txt_1', delta: 'It is 21°C in London.' },
        { type: 'text-end', id: 'txt_1' },
        { type: 'finish-step' },
        { type: 'finish', finishReason: 'stop' },
      ]);
    });

    it('round-trips a user message', async () => {
      const message: AI.UIMessage = { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] };
      expect(await roundTrip([{ type: 'user-message', message }])).toStrictEqual([{ type: 'user-message', message }]);
    });

    it('reads a late joiner’s full-content update as one delta carrying the text so far', async () => {
      const [start, first, second] = await deliveriesThrough(adapterOn, turn.slice(7, 10));
      if (start === undefined || first === undefined || second === undefined) throw new Error('fixture');
      // A joiner who saw nothing of the stream receives the platform's
      // full-content update in place of the second append, on the message the
      // first delta opened.
      expect(second.serial).toBe(first.serial);
      const [update] = historyOf([first, second]);
      expect(update?.action).toBe('message.update');
      expect(chunksOf(update === undefined ? [] : [update])).toEqual([
        { type: 'text-delta', id: 'txt_1', delta: 'It is 21°C in London.' },
      ]);
    });

    it('delivers a create per message, a patch per later delta on the serial the first delta opened, and an update that ends the stream', async () => {
      const deliveries = await deliveriesThrough(adapterOn, turn);
      expect(deliveries.every((d) => d.name === VERCEL_MESSAGE_NAME)).toBe(true);
      expect(deliveries.map((d) => d.action)).toEqual([
        'message.create',
        'message.create',
        'message.create',
        'message.create',
        'message.patch',
        'message.update',
        'message.create',
        'message.create',
        'message.create',
        'message.create',
        'message.patch',
        'message.update',
        'message.create',
        'message.create',
        'message.create',
      ]);
      expect(deliveries[4]?.serial).toBe(deliveries[3]?.serial);
      expect(deliveries[4]?.patches).toEqual({
        data: [{ op: 'append', path: '/inputTextDelta', data: '"London"}' }],
      });
      expect(deliveries[10]?.serial).toBe(deliveries[9]?.serial);
      expect(deliveries[10]?.patches).toEqual({ data: [{ op: 'append', path: '/delta', data: ' in London.' }] });
    });

    it('flags a transient data part ephemeral', async () => {
      const [delivery] = await deliveriesThrough(adapterOn, [{ type: 'data-progress', data: 0.5, transient: true }]);
      expect(delivery?.extras).toEqual({ ephemeral: true });
    });

    it('reads the same chunks when every patch arrives instead as a whole update of its message', async () => {
      const deliveries = await deliveriesThrough(adapterOn, turn);
      const updates = asWholeUpdates(deliveries);

      expect(deliveries.map((d) => d.action)).toContain('message.patch');
      expect(updates.map((d) => d.action)).not.toContain('message.patch');
      expect(chunksOf(updates)).toStrictEqual(chunksOf(deliveries));
      expect(chunksOf(updates)).toStrictEqual(turn);
    });

    it('folds live and from history with the AI SDK’s reducer into the message the agent streamed', async () => {
      // CAST: the turn holds only UIMessageChunks.
      const expected = await foldWithProviderReducer(turn as AI.UIMessageChunk[]);
      const deliveries = await deliveriesThrough(adapterOn, turn);
      // CAST: as above.
      const live = chunksOf(deliveries) as AI.UIMessageChunk[];
      // CAST: as above.
      const stored = chunksOf(historyOf(deliveries)) as AI.UIMessageChunk[];
      expect(await foldWithProviderReducer(live)).toStrictEqual(expected);
      expect(await foldWithProviderReducer(stored)).toStrictEqual(expected);
      expect(expected?.parts).toContainEqual(expect.objectContaining({ type: 'text', text: 'It is 21°C in London.' }));
    });
  });

  describe('its operations', () => {
    const open = { streams: [{ key: 't1', serial: 'serial-1' }] };

    it('send publishes a whole event and refuses a delta', async () => {
      const channel = createMockChannel();
      const adapter = vercelAdapter(channel);
      await expect(adapter.send({ type: 'start-step' })).resolves.toEqual({ serial: 'serial-1' });
      await expect(adapter.send(streamedDelta('a'))).rejects.toBeErrorInfoWithCode(ErrorCode.InvalidArgument);
      expect(channel.writes.map((w) => w.kind)).toEqual(['publish']);
    });

    it('pipe and pipeEach each write a stream and let go of it', async () => {
      const channel = createMockChannel();
      const adapter = vercelAdapter(channel);
      await expect(adapter.pipe(streamOf(streamedDelta('a'), streamedDelta('b')))).resolves.toEqual({
        lastPublishSerial: 'serial-1',
        serial: 'serial-1',
      });
      expect(channel.streams[0]?.message.data).toEqual(streamedDelta('ab'));
      expect(channel.streams[0]?.closed).toBe(true);
      const serials: (string | undefined)[] = [];
      for await (const { serial } of adapter.pipeEach(streamOf(streamedDelta('c')))) serials.push(serial);
      expect(serials).toEqual(['serial-2']);
      expect(channel.streams[1]?.closed).toBe(true);
    });

    it('a writer flushes and closes the streams its writes opened', async () => {
      const channel = createMockChannel();
      const writer = vercelAdapter(channel).newWriter();
      writer.write(streamedDelta('a'));
      await expect(writer.flush()).resolves.toEqual({ serial: 'serial-1', handoff: open });
      writer.write(streamedDelta('b'));
      expect(channel.streams[0]?.closed).toBe(false);
      await expect(writer.close()).resolves.toEqual({ serial: 'serial-1', handoff: open });
      expect(channel.streams[0]?.message.data).toEqual(streamedDelta('ab'));
      expect(channel.streams[0]?.closed).toBe(true);
    });

    it('abort stops a writer, and an `await using` block closes one', async () => {
      const channel = createMockChannel();
      const adapter = vercelAdapter(channel);
      const stopped = adapter.newWriter();
      stopped.write(streamedDelta('a'));
      await stopped.flush();
      stopped.abort();
      expect(channel.streams[0]?.aborted).toBe(true);
      expect(() => {
        stopped.write(streamedDelta('b'));
      }).toThrowErrorInfoWithCode(ErrorCode.StreamClosed);

      const leave = async (): Promise<void> => {
        await using scoped = adapter.newWriter();
        scoped.write(streamedDelta('a'));
      };
      await leave();
      expect(channel.streams[1]?.closed).toBe(true);
    });

    it('writes its headers on a publish and on the message a stream opens', async () => {
      const channel = createMockChannel();
      const adapter = vercelAdapter(channel, { headers: { turn: 't1' } });
      await adapter.pipe(streamOf({ type: 'start-step' }, streamedDelta('a')));
      expect(
        channel.writes.map((w): [string, unknown] => [w.kind, 'message' in w ? w.message?.extras : undefined]),
      ).toEqual([
        ['publish', { headers: { turn: 't1' } }],
        ['open', { headers: { turn: 't1' }, ai: { streamState: 'streaming' } }],
        ['update', { headers: { turn: 't1' }, ai: { streamState: 'aborted' } }],
        ['close', undefined],
      ]);
    });

    it("lays a call's headers over its own, for a send and for a pipe", async () => {
      const channel = createMockChannel();
      const adapter = vercelAdapter(channel, { headers: { turn: 't1', region: 'eu' } });
      await adapter.send({ type: 'start-step' }, { headers: { turn: 't2' } });
      await adapter.pipe(streamOf(streamedDelta('a')), { headers: { requestId: 'r1' } });
      expect(
        channel.writes.map((w): [string, unknown] => [w.kind, 'message' in w ? w.message?.extras : undefined]),
      ).toEqual([
        ['publish', { headers: { turn: 't2', region: 'eu' } }],
        ['open', { headers: { turn: 't1', region: 'eu', requestId: 'r1' }, ai: { streamState: 'streaming' } }],
        ['update', { headers: { turn: 't1', region: 'eu', requestId: 'r1' }, ai: { streamState: 'aborted' } }],
        ['close', undefined],
      ]);
    });

    it('carries on the streams of a handoff in the writer that adopts it', async () => {
      const channel = createMockChannel();
      const first = vercelAdapter(channel).newWriter();
      first.write(streamedDelta('a'));
      const { serial: opened, handoff } = await first.close();
      const second = vercelAdapter(channel).adoptWriter(handoff);
      second.write(streamedDelta('b'));
      await expect(second.flush()).resolves.toEqual({ serial: opened, handoff });
      expect(channel.getMessage).toHaveBeenCalledWith(opened);
      expect(channel.writes.filter((w) => w.kind === 'open')).toHaveLength(1);
      expect(channel.streams.at(-1)?.serial).toBe(opened);
      expect(channel.streams.at(-1)?.message.data).toEqual(streamedDelta('ab'));
    });
  });
});
