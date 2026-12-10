import type * as Ably from '@ably/pubsub-core';
import type * as AI from 'ai';
import { describe, expect, it } from 'vitest';

import type { ChannelWriter } from '../../../src/core/agent/index.js';
import { ErrorCode } from '../../../src/errors.js';
import { vercelAdapter } from '../../../src/vercel/agent/adapter.js';
import { VERCEL_MESSAGE_NAME } from '../../../src/vercel/events.js';
import type { VercelEvent } from '../../../src/vercel/index.js';
import { createMockChannel } from '../../helper/mock-channel.js';
import { streamOf } from '../../helper/streams.js';
import { foldWithProviderReducer } from '../../helper/ui-message-fold.js';
import { deliveriesThrough, eventsRead, historyOf, writesNamed, writtenThrough } from '../../helper/wire.js';

/**
 * The Vercel adapter over a channel, as the wire helpers take it.
 * @param channel - The channel.
 * @returns The adapter.
 */
const adapterOn = (channel: ChannelWriter) => vercelAdapter(channel);

const written = async (events: VercelEvent[]) => writtenThrough(adapterOn, events);

const { publish, open, patch, close } = writesNamed(VERCEL_MESSAGE_NAME);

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

/**
 * A later delta as a subscriber reads it: the chunk its stream opened with,
 * the field at the patch's path set to the appended text.
 * @param opener - The chunk the stream's message opened with.
 * @param path - The patch's path.
 * @param text - The appended text.
 * @returns The chunk.
 */
const appended = (opener: VercelEvent, path: string, text: string): VercelEvent => ({
  ...opener,
  [path.slice(1)]: text,
});

const chunksOf = (deliveries: Ably.InboundMessage[]): VercelEvent[] => eventsRead(deliveries, appended);

/**
 * A delta of one stream, for the tests of the adapter's operations.
 * @param text - The delta's text.
 * @returns The event.
 */
const streamedDelta = (text: string): VercelEvent => ({ type: 'text-delta', id: 't1', delta: text });

describe('the Vercel agent adapter’s writes', () => {
  it('publishes each chunk that does not stream whole as the message data', async () => {
    const chunks = [...turn, ...wholeChunks].filter((e) => !e.type.endsWith('-delta'));
    const { channel, serials } = await written(chunks);
    expect(channel.writes).toEqual(chunks.map((chunk, i) => publish(`serial-${String(i + 1)}`, chunk)));
    expect(serials).toEqual(chunks.map((_, i) => `serial-${String(i + 1)}`));
  });

  it('writes a turn as publishes, with each stream’s deltas on the message its first delta opened', async () => {
    const { channel, serials } = await written(turn);
    expect(channel.writes).toEqual([
      publish('serial-1', turn[0]),
      publish('serial-2', turn[1]),
      publish('serial-3', turn[2]),
      open('serial-4', turn[3]),
      patch('serial-4', '/inputTextDelta', '"London"}'),
      close('serial-4'),
      publish('serial-5', turn[5]),
      publish('serial-6', turn[6]),
      publish('serial-7', turn[7]),
      open('serial-8', turn[8]),
      patch('serial-8', '/delta', ' in London.'),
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
        close('serial-1'),
        publish('serial-2', end),
        open('serial-3', delta),
      ]);
    }
  });

  it('opens no stream with a start chunk', async () => {
    const { channel } = await written([
      { type: 'text-start', id: 'txt_1' },
      { type: 'text-delta', id: 'txt_1', delta: 'hi' },
    ]);
    expect(channel.writes).toEqual([
      publish('serial-1', { type: 'text-start', id: 'txt_1' }),
      open('serial-2', { type: 'text-delta', id: 'txt_1', delta: 'hi' }),
    ]);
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
        close('serial-1'),
        publish('serial-2', start),
        open('serial-3', delta),
      ]);
    }
  });

  it('publishes a data part whole, ephemeral when transient', async () => {
    const kept: VercelEvent = { type: 'data-weather', id: 'w1', data: { temp: 21 } };
    const transient: VercelEvent = { type: 'data-progress', data: 0.5, transient: true };
    const { channel } = await written([kept, transient]);
    expect(channel.writes).toEqual([publish('serial-1', kept), publish('serial-2', transient, { ephemeral: true })]);
  });

  it('publishes a user message whole', async () => {
    const message: AI.UIMessage = { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] };
    const { channel } = await written([{ type: 'user-message', message }]);
    expect(channel.writes).toEqual([publish('serial-1', { type: 'user-message', message })]);
  });

  it('rejects a chunk type outside the union with InvalidArgument, writes nothing and keeps running', async () => {
    const channel = createMockChannel();
    const adapter = vercelAdapter(channel);
    // CAST: an event outside the union, to exercise the unlisted-type path.
    const rogue = { type: 'not-a-chunk' } as unknown as VercelEvent;
    await expect(adapter.write(rogue)).rejects.toBeErrorInfo({
      code: ErrorCode.InvalidArgument,
      message: "unable to write event; unknown type 'not-a-chunk'",
    });
    expect(channel.writes).toEqual([]);
    expect(await adapter.write({ type: 'start-step' })).toBe('serial-1');
  });

  describe('on the wire', () => {
    it('delivers a create per message and a patch per later delta, on the serial the first delta opened', async () => {
      const deliveries = await deliveriesThrough(adapterOn, turn);
      expect(deliveries.map((d) => d.name)).toEqual(turn.map(() => VERCEL_MESSAGE_NAME));
      expect(deliveries.map((d) => d.action)).toEqual([
        'message.create',
        'message.create',
        'message.create',
        'message.create',
        'message.patch',
        'message.create',
        'message.create',
        'message.create',
        'message.create',
        'message.patch',
        'message.create',
        'message.create',
        'message.create',
      ]);
      expect(deliveries[4]?.serial).toBe(deliveries[3]?.serial);
      expect(deliveries[4]?.patches).toEqual({
        data: [{ op: 'append', path: '/inputTextDelta', data: '"London"}' }],
      });
      expect(deliveries[9]?.serial).toBe(deliveries[8]?.serial);
      expect(deliveries[9]?.patches).toEqual({ data: [{ op: 'append', path: '/delta', data: ' in London.' }] });
    });

    it('reads back the turn chunk for chunk, live', async () => {
      expect(chunksOf(await deliveriesThrough(adapterOn, turn))).toStrictEqual(turn);
    });

    it('reads back history as the turn, with each stream’s deltas joined into one', async () => {
      expect(chunksOf(historyOf(await deliveriesThrough(adapterOn, turn)))).toStrictEqual([
        ...turn.slice(0, 3),
        { type: 'tool-input-delta', toolCallId: 'call_1', inputTextDelta: '{"city":"London"}' },
        ...turn.slice(5, 8),
        { type: 'text-delta', id: 'txt_1', delta: 'It is 21°C in London.' },
        ...turn.slice(10),
      ]);
    });

    it('flags a transient data part ephemeral', async () => {
      const [delivery] = await deliveriesThrough(adapterOn, [{ type: 'data-progress', data: 0.5, transient: true }]);
      expect(delivery?.extras).toEqual({ ephemeral: true });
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

    it('flush, pipe and close act on the streams its writes opened', async () => {
      const channel = createMockChannel();
      const adapter = vercelAdapter(channel);
      await adapter.write(streamedDelta('a'));
      await expect(adapter.flush()).resolves.toEqual({ serial: 'serial-1', handoff: open });
      await expect(adapter.pipe(streamOf(streamedDelta('b')))).resolves.toEqual({
        lastPublishSerial: 'serial-1',
        serial: 'serial-1',
      });
      expect(channel.streams[0]?.message.data).toEqual(streamedDelta('ab'));
      expect(channel.streams[0]?.closed).toBe(true);
      await expect(adapter.close()).resolves.toEqual({ serial: 'serial-1', handoff: open });
    });

    it('abort stops it, and an `await using` block closes it', async () => {
      const channel = createMockChannel();
      const stopped = vercelAdapter(channel);
      await stopped.write(streamedDelta('a'));
      stopped.abort();
      expect(channel.streams[0]?.aborted).toBe(true);
      await expect(stopped.write(streamedDelta('b'))).rejects.toBeErrorInfoWithCode(ErrorCode.OperationCancelled);

      const leave = async (): Promise<void> => {
        await using scoped = vercelAdapter(channel);
        await scoped.write(streamedDelta('a'));
      };
      await leave();
      expect(channel.streams[1]?.closed).toBe(true);
    });

    it('writes its headers on a publish and on the message a stream opens', async () => {
      const channel = createMockChannel();
      const adapter = vercelAdapter(channel, { headers: { turn: 't1' } });
      await adapter.write({ type: 'start-step' });
      await adapter.write(streamedDelta('a'));
      await adapter.flush();
      expect(
        channel.writes.map((w): [string, unknown] => [w.kind, 'message' in w ? w.message.extras : undefined]),
      ).toEqual([
        ['publish', { headers: { turn: 't1' } }],
        ['open', { headers: { turn: 't1' } }],
      ]);
    });

    it('carries on the streams of the handoff it is created with', async () => {
      const channel = createMockChannel();
      const first = vercelAdapter(channel);
      const opened = await first.write(streamedDelta('a'));
      const { handoff } = await first.close();
      const second = vercelAdapter(channel, { handoff });
      await expect(second.write(streamedDelta('b'))).resolves.toBe(opened);
      await second.flush();
      expect(channel.getMessage).toHaveBeenCalledWith(opened);
      expect(channel.writes.filter((w) => w.kind === 'open')).toHaveLength(1);
      expect(channel.streams.at(-1)?.serial).toBe(opened);
      expect(channel.streams.at(-1)?.message.data).toEqual(streamedDelta('ab'));
    });
  });
});
