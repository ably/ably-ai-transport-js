import type * as Ably from '@ably/pubsub-core';
import type * as AGUI from '@ag-ui/core';
import { EventType } from '@ag-ui/core';
import { describe, expect, it } from 'vitest';

import { agUiAdapter } from '../../../src/ag-ui/agent/adapter.js';
import { AG_UI_MESSAGE_NAME } from '../../../src/ag-ui/events.js';
import type { ChannelWriter } from '../../../src/core/agent/index.js';
import { ErrorCode } from '../../../src/errors.js';
import { foldWithAGUIReducer } from '../../helper/ag-ui-fold.js';
import { createMockChannel } from '../../helper/mock-channel.js';
import { streamOf } from '../../helper/streams.js';
import { deliveriesThrough, eventsRead, historyOf, writesNamed, writtenThrough } from '../../helper/wire.js';
import {
  at,
  chunkRun,
  decodedOf,
  history,
  messagesSnapshot,
  prompt,
  reasoningRun,
  runInput,
  textRun,
  toolRun,
  wholeEvents,
  withRawEvents,
} from '../fixtures.js';

/**
 * The AG-UI adapter over a channel, as the wire helpers take it.
 * @param channel - The channel.
 * @returns The adapter.
 */
const adapterOn = (channel: ChannelWriter) => agUiAdapter(channel);

const written = async (events: AGUI.Event[]) => writtenThrough(adapterOn, events);

const { publish, open, close, ...writes } = writesNamed(AG_UI_MESSAGE_NAME);

/**
 * The mock channel's record of a later content event appending its text to
 * the stream's `delta`.
 * @param serial - The message's serial.
 * @param text - The appended text.
 * @returns The write.
 */
const patch = (serial: string, text: string) => writes.patch(serial, '/delta', text);

/**
 * Each event published whole, in order, by a fresh adapter.
 * @param events - The events.
 * @returns The writes.
 */
const publishedWhole = (events: AGUI.Event[]) => events.map((e, i) => publish(`serial-${String(i + 1)}`, e));

/**
 * A later content event as a subscriber reads it: the event its stream opened
 * with, its `delta` set to the appended text.
 * @param opener - The event the stream's message opened with.
 * @param path - The patch's path.
 * @param text - The appended text.
 * @returns The event.
 */
const appended = (opener: AGUI.Event, path: string, text: string): AGUI.Event => {
  if (path !== '/delta') throw new Error('fixture');
  // CAST: only a content event opens a message that is patched, and it carries `delta`.
  return { ...opener, delta: text } as AGUI.Event;
};

const eventsOf = (deliveries: Ably.InboundMessage[]): AGUI.Event[] => eventsRead(deliveries, appended);

/**
 * What a live subscriber reads for `events`.
 * @param events - The events the agent piped.
 * @returns The events, in order.
 */
const live = async (events: AGUI.Event[]): Promise<AGUI.Event[]> =>
  eventsOf(await deliveriesThrough(adapterOn, events));

/**
 * What a subscriber that reads history reads for `events`.
 * @param events - The events the agent piped.
 * @returns The events, oldest first.
 */
const fromHistory = async (events: AGUI.Event[]): Promise<AGUI.Event[]> =>
  eventsOf(historyOf(await deliveriesThrough(adapterOn, events)));

/**
 * A run's start whose input carries only the prompt that started the run, and
 * one whose input repeats the whole conversation.
 */
const runStarts: AGUI.Event[] = [
  at(textRun, 0),
  { type: EventType.RUN_STARTED, threadId: 'th1', runId: 'r1', input: { ...runInput, messages: [...history, prompt] } },
];

/**
 * A delta of one stream, for the tests of the adapter's operations.
 * @param text - The delta's text.
 * @returns The event.
 */
const streamedDelta = (text: string): AGUI.Event => ({
  type: EventType.TEXT_MESSAGE_CONTENT,
  messageId: 'm1',
  delta: text,
});

describe('the AG-UI agent adapter’s writes', () => {
  describe('what each event becomes', () => {
    it('appends a text message’s deltas under its id and publishes the rest whole', async () => {
      const { channel, serials } = await written(textRun);
      expect(channel.writes).toEqual([
        publish('serial-1', at(textRun, 0)),
        publish('serial-2', at(textRun, 1)),
        open('serial-3', at(textRun, 2)),
        patch('serial-3', '21°C in '),
        patch('serial-3', 'London.'),
        close('serial-3'),
        publish('serial-4', at(textRun, 5)),
        publish('serial-5', at(textRun, 6)),
      ]);
      expect(serials).toEqual(['serial-1', 'serial-2', 'serial-3', 'serial-3', 'serial-3', 'serial-4', 'serial-5']);
    });

    it('appends a tool call’s arguments under its call id', async () => {
      const { channel } = await written(toolRun);
      expect(channel.writes).toEqual([
        publish('serial-1', at(toolRun, 0)),
        publish('serial-2', at(toolRun, 1)),
        open('serial-3', at(toolRun, 2)),
        patch('serial-3', '"London"}'),
        close('serial-3'),
        publish('serial-4', at(toolRun, 4)),
        publish('serial-5', at(toolRun, 5)),
        publish('serial-6', at(toolRun, 6)),
      ]);
    });

    it('keeps a reasoning stream and a text stream under one id apart', async () => {
      const { channel } = await written(reasoningRun);
      expect(channel.writes).toEqual([
        publish('serial-1', at(reasoningRun, 0)),
        publish('serial-2', at(reasoningRun, 1)),
        publish('serial-3', at(reasoningRun, 2)),
        open('serial-4', at(reasoningRun, 3)),
        publish('serial-5', at(reasoningRun, 4)),
        open('serial-6', at(reasoningRun, 5)),
        patch('serial-4', 'wants weather.'),
        patch('serial-6', 'check.'),
        close('serial-4'),
        publish('serial-7', at(reasoningRun, 8)),
        publish('serial-8', at(reasoningRun, 9)),
        close('serial-6'),
        publish('serial-9', at(reasoningRun, 10)),
        publish('serial-10', at(reasoningRun, 11)),
      ]);
    });

    it('starts a stream afresh with its start event: one cut off before its end is closed, and the next deltas open a message of their own', async () => {
      const streams: [AGUI.Event, AGUI.Event][] = [
        [
          { type: EventType.TEXT_MESSAGE_START, messageId: 'm1', role: 'assistant' },
          { type: EventType.TEXT_MESSAGE_CONTENT, messageId: 'm1', delta: 'hi' },
        ],
        [
          { type: EventType.TOOL_CALL_START, toolCallId: 't1', toolCallName: 'weather' },
          { type: EventType.TOOL_CALL_ARGS, toolCallId: 't1', delta: '{}' },
        ],
        [
          { type: EventType.REASONING_MESSAGE_START, messageId: 'm1', role: 'reasoning' },
          { type: EventType.REASONING_MESSAGE_CONTENT, messageId: 'm1', delta: 'hmm' },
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

    it('keeps a messages snapshot off the channel', async () => {
      const { channel, serials } = await written([messagesSnapshot]);
      expect(serials).toEqual([undefined]);
      expect(channel.writes).toEqual([]);
    });

    it('publishes a run’s start whole, with the messages on its input', async () => {
      const { channel } = await written(runStarts);
      expect(channel.writes).toEqual(publishedWhole(runStarts));
    });

    it('publishes each event with its rawEvent', async () => {
      const { channel } = await written(withRawEvents(textRun).slice(0, 3));
      expect(channel.writes).toEqual([
        publish('serial-1', { ...at(textRun, 0), rawEvent: { type: 'provider.event', index: 0 } }),
        publish('serial-2', { ...at(textRun, 1), rawEvent: { type: 'provider.event', index: 1 } }),
        open('serial-3', { ...at(textRun, 2), rawEvent: { type: 'provider.event', index: 2 } }),
      ]);
    });

    it('publishes every chunk whole, and does not append to it', async () => {
      const chunks: AGUI.Event[] = [
        ...chunkRun,
        { type: EventType.TEXT_MESSAGE_CHUNK, delta: 'no id' },
        { type: EventType.TOOL_CALL_CHUNK, delta: 'no id' },
        { type: EventType.REASONING_MESSAGE_CHUNK, messageId: 'm7', delta: 'hmm' },
      ];
      const { channel } = await written(chunks);
      expect(channel.writes).toEqual(publishedWhole(chunks));
    });

    it('publishes every other event whole, and does not append to it', async () => {
      const { channel } = await written(wholeEvents);
      expect(channel.writes).toEqual(publishedWhole(wholeEvents));
    });

    it('rejects an event type the adapter does not know with InvalidArgument and writes nothing', async () => {
      const channel = createMockChannel();
      const adapter = agUiAdapter(channel);
      // CAST: an event of a type AG-UI does not declare, as a newer release would send.
      const rogue = { type: 'THINKING_START' } as unknown as AGUI.Event;
      await expect(adapter.write(rogue)).rejects.toBeErrorInfo({
        code: ErrorCode.InvalidArgument,
        message: "unable to write event; unknown type 'THINKING_START'",
      });
      expect(channel.writes).toEqual([]);
    });
  });

  describe('on the wire', () => {
    it('delivers a create per message and a patch per later delta, on the serial the first delta opened', async () => {
      const deliveries = await deliveriesThrough(adapterOn, textRun);
      expect(deliveries.every((d) => d.name === AG_UI_MESSAGE_NAME)).toBe(true);
      expect(deliveries.map((d) => d.action)).toEqual([
        'message.create',
        'message.create',
        'message.create',
        'message.patch',
        'message.patch',
        'message.create',
        'message.create',
      ]);
      expect(deliveries[3]?.serial).toBe(deliveries[2]?.serial);
      expect(deliveries[4]?.serial).toBe(deliveries[2]?.serial);
      expect(deliveries[4]?.patches).toEqual({ data: [{ op: 'append', path: '/delta', data: 'London.' }] });
    });

    it('delivers nothing for a messages snapshot', async () => {
      expect(await deliveriesThrough(adapterOn, [messagesSnapshot])).toEqual([]);
    });

    it('reads back every run live, a later delta carrying the first delta’s other fields', async () => {
      for (const run of [toolRun, reasoningRun, chunkRun, [...wholeEvents, messagesSnapshot], runStarts]) {
        expect(await live(run)).toStrictEqual(decodedOf(run));
      }
      // A patch carries only the text, so the later deltas read back with the
      // first delta's timestamp and rawEvent.
      const run = withRawEvents(textRun);
      expect(await live(run)).toStrictEqual([
        ...run.slice(0, 3),
        { ...at(run, 2), delta: '21°C in ' },
        { ...at(run, 2), delta: 'London.' },
        ...run.slice(5),
      ]);
    });

    it('reads back history as the run, with each stream’s deltas joined into the first', async () => {
      const run = withRawEvents(textRun);
      expect(await fromHistory(run)).toStrictEqual([
        ...run.slice(0, 2),
        { ...at(run, 2), delta: 'It is 21°C in London.' },
        ...run.slice(5),
      ]);
    });

    it('reads back a chunk stream from history one chunk per message, as the agent produced it', async () => {
      expect(await fromHistory(chunkRun)).toStrictEqual(chunkRun);
    });

    it('reads back a reasoning stream and a text stream under one id from history as two joined deltas', async () => {
      const stored = await fromHistory(reasoningRun);
      expect(stored.filter((e) => e.type.endsWith('_CONTENT'))).toStrictEqual([
        { type: 'REASONING_MESSAGE_CONTENT', messageId: 'm3', delta: 'The user wants weather.' },
        { type: 'TEXT_MESSAGE_CONTENT', messageId: 'm3', delta: 'Let me check.' },
      ]);
    });

    it('merges live deliveries and history with AG-UI’s reducer into the same messages', async () => {
      // Not the reasoning run: AG-UI's reducer keys its messages by id, so a
      // reasoning message and a text message that share one merge into one.
      for (const run of [textRun, toolRun, chunkRun]) {
        const expected = await foldWithAGUIReducer(run, history);
        expect(await foldWithAGUIReducer(await live(run), history)).toStrictEqual(expected);
        expect(await foldWithAGUIReducer(await fromHistory(run), history)).toStrictEqual(expected);
        expect(expected.length).toBeGreaterThan(history.length);
      }
    });
  });

  describe('its operations', () => {
    const open = { streams: [{ key: 'text:m1', serial: 'serial-1' }] };

    it('flush, pipe and close act on the streams its writes opened', async () => {
      const channel = createMockChannel();
      const adapter = agUiAdapter(channel);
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
      const stopped = agUiAdapter(channel);
      await stopped.write(streamedDelta('a'));
      stopped.abort();
      expect(channel.streams[0]?.aborted).toBe(true);
      await expect(stopped.write(streamedDelta('b'))).rejects.toBeErrorInfoWithCode(ErrorCode.OperationCancelled);

      const leave = async (): Promise<void> => {
        await using scoped = agUiAdapter(channel);
        await scoped.write(streamedDelta('a'));
      };
      await leave();
      expect(channel.streams[1]?.closed).toBe(true);
    });

    it('writes its headers on a publish and on the message a stream opens', async () => {
      const channel = createMockChannel();
      const adapter = agUiAdapter(channel, { headers: { turn: 't1' } });
      await adapter.write(at(textRun, 0));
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
      const first = agUiAdapter(channel);
      const opened = await first.write(streamedDelta('a'));
      const { handoff } = await first.close();
      const second = agUiAdapter(channel, { handoff });
      await expect(second.write(streamedDelta('b'))).resolves.toBe(opened);
      await second.flush();
      expect(channel.getMessage).toHaveBeenCalledWith(opened);
      expect(channel.writes.filter((w) => w.kind === 'open')).toHaveLength(1);
      expect(channel.streams.at(-1)?.serial).toBe(opened);
      expect(channel.streams.at(-1)?.message.data).toEqual(streamedDelta('ab'));
    });
  });
});
