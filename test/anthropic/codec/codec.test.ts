import type * as Ably from '@ably/pubsub-core';
import { APIError } from '@anthropic-ai/sdk';
import { describe, expect, it } from 'vitest';

import { anthropicAdapter } from '../../../src/anthropic/adapter.js';
import { ANTHROPIC_MESSAGE_NAME } from '../../../src/anthropic/codec/events.js';
import { anthropicFormat } from '../../../src/anthropic/format.js';
import type { AnthropicEvent } from '../../../src/anthropic/index.js';
import type { ChannelWriter } from '../../../src/core/adapter/index.js';
import { ErrorCode } from '../../../src/errors.js';
import { foldWithMessageStream } from '../../helper/anthropic-fold.js';
import { createMockChannel } from '../../helper/mock-channel.js';
import { streamOf } from '../../helper/streams.js';
import {
  asWholeUpdates,
  deliveriesThrough,
  eventsRead,
  historyOf,
  writesNamed,
  writtenThrough,
} from '../../helper/wire.js';
import { at, citation, emptyText, failedTurn, openedMessage, searchTurn, toolResult, toolTurn } from './fixtures.js';

/**
 * The Anthropic adapter over a channel, as the wire helpers take it.
 * @param channel - The channel.
 * @returns The adapter.
 */
const adapterOn = (channel: ChannelWriter) => anthropicAdapter(channel);

const written = async (events: AnthropicEvent[]) => writtenThrough(adapterOn, events);

const { publish, open, patch, close, ended } = writesNamed(ANTHROPIC_MESSAGE_NAME);

const eventsOf = (deliveries: Ably.InboundMessage[]): AnthropicEvent[] => eventsRead(deliveries, anthropicFormat);

/**
 * What a subscriber that reads history reads for `events`.
 * @param events - The events the agent piped.
 * @returns The events, oldest first.
 */
const fromHistory = async (events: AnthropicEvent[]): Promise<AnthropicEvent[]> =>
  eventsOf(historyOf(await deliveriesThrough(adapterOn, events)));

/**
 * What a live subscriber reads for `events`.
 * @param events - The events the agent piped.
 * @returns The events, in order.
 */
const live = async (events: AnthropicEvent[]): Promise<AnthropicEvent[]> =>
  eventsOf(await deliveriesThrough(adapterOn, events));

/**
 * A delta of one stream, for the tests of the adapter's operations.
 * @param text - The delta's text.
 * @returns The event.
 */
const streamedDelta = (text: string): AnthropicEvent => ({
  type: 'content_block_delta',
  index: 0,
  delta: { type: 'text_delta', text },
});

describe('the Anthropic agent adapter', () => {
  describe('what each event becomes', () => {
    it('appends a block’s deltas under its index and publishes the rest whole', async () => {
      const { channel, serials } = await written(toolTurn);

      expect(channel.writes).toEqual([
        publish('serial-1', at(toolTurn, 0)),
        publish('serial-2', at(toolTurn, 1)),
        open('serial-3', at(toolTurn, 2)),
        patch('serial-3', '/delta/thinking', 'the weather.'),
        publish('serial-4', at(toolTurn, 4)),
        ended('serial-3'),
        close('serial-3'),
        publish('serial-5', at(toolTurn, 5)),
        publish('serial-6', at(toolTurn, 6)),
        open('serial-7', at(toolTurn, 7)),
        patch('serial-7', '/delta/text', 'London.'),
        ended('serial-7'),
        close('serial-7'),
        publish('serial-8', at(toolTurn, 9)),
        publish('serial-9', at(toolTurn, 10)),
        open('serial-10', at(toolTurn, 11)),
        patch('serial-10', '/delta/partial_json', '{"city":'),
        patch('serial-10', '/delta/partial_json', ' "London"}'),
        ended('serial-10'),
        close('serial-10'),
        publish('serial-11', at(toolTurn, 14)),
        publish('serial-12', at(toolTurn, 15)),
        publish('serial-13', at(toolTurn, 16)),
      ]);
      expect(serials).toEqual([
        'serial-1',
        'serial-2',
        'serial-3',
        'serial-3',
        'serial-4',
        'serial-5',
        'serial-6',
        'serial-7',
        'serial-7',
        'serial-8',
        'serial-9',
        'serial-10',
        'serial-10',
        'serial-10',
        'serial-11',
        'serial-12',
        'serial-13',
      ]);
    });

    it('publishes a signature and a citation whole, off the block’s key', async () => {
      const { channel } = await written([at(toolTurn, 2), at(toolTurn, 4), at(toolTurn, 3), at(searchTurn, 10)]);

      expect(channel.writes).toEqual([
        open('serial-1', at(toolTurn, 2)),
        publish('serial-2', at(toolTurn, 4)),
        patch('serial-1', '/delta/thinking', 'the weather.'),
        publish('serial-3', at(searchTurn, 10)),
      ]);
    });

    it('publishes a block that does not stream whole in its start, and its stop ends no live key', async () => {
      const { channel } = await written(searchTurn.slice(0, 8));

      expect(channel.writes).toEqual([
        publish('serial-1', at(searchTurn, 0)),
        publish('serial-2', at(searchTurn, 1)),
        publish('serial-3', at(searchTurn, 2)),
        publish('serial-4', at(searchTurn, 3)),
        open('serial-5', at(searchTurn, 4)),
        ended('serial-5'),
        close('serial-5'),
        publish('serial-6', at(searchTurn, 5)),
        publish('serial-7', at(searchTurn, 6)),
        publish('serial-8', at(searchTurn, 7)),
      ]);
    });

    it('starts a block’s index afresh with its start: a block cut off before its stop is closed, and the next deltas open a message of their own', async () => {
      const start: AnthropicEvent = { type: 'content_block_start', index: 0, content_block: emptyText };
      const delta: AnthropicEvent = {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'hi' },
      };
      const { channel } = await written([delta, start, delta]);

      expect(channel.writes).toEqual([
        open('serial-1', delta),
        ended('serial-1', 'aborted'),
        close('serial-1'),
        publish('serial-2', start),
        open('serial-3', delta),
      ]);
    });

    it('sends message_start with the content the API sent, and leaves the agent’s event as it was', async () => {
      // The SDK yields message_start with the Message it keeps adding blocks
      // to, so by write time it can hold blocks that stream on their own.
      const grown: AnthropicEvent = {
        type: 'message_start',
        message: { ...openedMessage('msg_1'), content: [{ ...emptyText, text: 'Let me check' }] },
      };

      const { channel } = await written([grown]);

      expect(channel.writes).toEqual([publish('serial-1', { type: 'message_start', message: openedMessage('msg_1') })]);
      expect(grown.message.content).toHaveLength(1);
    });

    it('publishes input messages as the message data', async () => {
      const { channel } = await written([{ type: 'input', messages: toolResult }]);

      expect(channel.writes).toEqual([publish('serial-1', { type: 'input', messages: toolResult })]);
    });

    it('publishes an error as its own message, not as part of the unfinished text block', async () => {
      const { channel } = await written(failedTurn);

      expect(channel.writes).toEqual([
        publish('serial-1', at(failedTurn, 0)),
        publish('serial-2', at(failedTurn, 1)),
        open('serial-3', at(failedTurn, 2)),
        publish('serial-4', at(failedTurn, 3)),
      ]);
    });

    it('rejects for a delta type the adapter does not know', async () => {
      const channel = createMockChannel();
      const adapter = anthropicAdapter(channel);
      // CAST: a delta outside the SDK's union, as a newer API version may send.
      const rogue = {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'compaction_delta' },
      } as unknown as AnthropicEvent;

      await expect(adapter.send(rogue)).rejects.toBeErrorInfo({
        code: ErrorCode.InvalidArgument,
        message: "unable to send; unknown type 'content_block_delta'",
      });
      expect(channel.writes).toEqual([]);
    });

    it('rejects for an event type outside the union', async () => {
      const channel = createMockChannel();
      const adapter = anthropicAdapter(channel);
      // CAST: an event outside the union, to exercise the unlisted-type path.
      const rogue = { type: 'message_restart' } as unknown as AnthropicEvent;

      await expect(adapter.send(rogue)).rejects.toBeErrorInfo({
        code: ErrorCode.InvalidArgument,
        message: "unable to send; unknown type 'message_restart'",
      });
      expect(channel.writes).toEqual([]);
    });
  });

  describe('on the wire', () => {
    it('round-trips both turns event for event', async () => {
      expect(await live(toolTurn)).toStrictEqual(toolTurn);
      expect(await live(searchTurn)).toStrictEqual(searchTurn);
    });

    it('reads history as the turn the agent produced, with each block’s deltas joined', async () => {
      // A block's deltas share one message, which keeps the fields of the
      // first delta, so each block reads back as one delta with all its text.
      expect(await fromHistory(toolTurn)).toStrictEqual([
        at(toolTurn, 0),
        at(toolTurn, 1),
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'thinking_delta', thinking: 'The user wants the weather.' },
        },
        at(toolTurn, 4),
        at(toolTurn, 5),
        at(toolTurn, 6),
        { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Let me check London.' } },
        at(toolTurn, 9),
        at(toolTurn, 10),
        {
          type: 'content_block_delta',
          index: 2,
          delta: { type: 'input_json_delta', partial_json: '{"city": "London"}' },
        },
        ...toolTurn.slice(14),
      ]);
    });

    it('reads a late joiner’s full-content update as one delta carrying the text so far', async () => {
      const deliveries = await deliveriesThrough(adapterOn, toolTurn);
      const first = deliveries[8];
      const second = deliveries[9];
      if (first === undefined || second === undefined) throw new Error('fixture');

      // The first text delta opened the message the second appends to; the
      // update the joiner receives is on that message.
      expect(second.serial).toBe(first.serial);

      const [update] = historyOf([first, second]);
      if (update === undefined) throw new Error('fixture');

      expect(update.action).toBe('message.update');
      expect(eventsOf([update])).toEqual([
        { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Let me check London.' } },
      ]);
    });

    it('delivers a create per message, a patch per later delta on the serial the first delta opened, and an update that ends the stream', async () => {
      const deliveries = await deliveriesThrough(adapterOn, toolTurn);
      expect(deliveries.every((d) => d.name === ANTHROPIC_MESSAGE_NAME)).toBe(true);
      const patches = new Set([3, 9, 14, 15]);
      const updates = new Set([5, 10, 16]);
      const actionAt = (i: number): string =>
        patches.has(i) ? 'message.patch' : updates.has(i) ? 'message.update' : 'message.create';
      expect(deliveries.map((d) => d.action)).toEqual(deliveries.map((_, i) => actionAt(i)));
      expect(deliveries[9]?.serial).toBe(deliveries[8]?.serial);
      expect(deliveries[9]?.patches).toEqual({ data: [{ op: 'append', path: '/delta/text', data: 'London.' }] });
    });

    it('round-trips the input messages', async () => {
      expect(await live([{ type: 'input', messages: toolResult }])).toStrictEqual([
        { type: 'input', messages: toolResult },
      ]);
    });

    it('round-trips a failed turn with its error, live and from history', async () => {
      expect(await live(failedTurn)).toStrictEqual(failedTurn);
      expect(await fromHistory(failedTurn)).toStrictEqual(failedTurn);
    });

    it('round-trips an error built from the APIError an agent caught, whatever its type', async () => {
      // conflict_error is an ErrorType that the SDK's ErrorObject does not name.
      const caught = new APIError(
        409,
        { type: 'error', error: { type: 'conflict_error', message: 'Conflict' } },
        undefined,
        new Headers({ 'request-id': 'req_2' }),
      );
      const event: AnthropicEvent = {
        type: 'error',
        error: { type: caught.type ?? 'api_error', message: caught.apiMessage ?? caught.message },
        // eslint-disable-next-line unicorn/no-null -- the Messages API's request_id is null when there is none
        request_id: caught.requestID ?? null,
      };

      expect(await live([event])).toStrictEqual([
        { type: 'error', error: { type: 'conflict_error', message: 'Conflict' }, request_id: 'req_2' },
      ]);
    });
  });

  describe('folded with the SDK’s MessageStream', () => {
    it('reads the same events, and builds the same Messages, when every patch arrives instead as a whole update of its message', async () => {
      const turns = [...toolTurn, ...searchTurn];
      const deliveries = await deliveriesThrough(adapterOn, turns);
      const updates = asWholeUpdates(deliveries);

      expect(deliveries.map((d) => d.action)).toContain('message.patch');
      expect(updates.map((d) => d.action)).not.toContain('message.patch');
      expect(eventsOf(updates)).toStrictEqual(eventsOf(deliveries));
      expect(await foldWithMessageStream(eventsOf(updates))).toStrictEqual(await foldWithMessageStream(turns));
    });

    it('builds the Messages the agent’s stream built, live and from history', async () => {
      const turns = [...toolTurn, ...searchTurn];
      const expected = await foldWithMessageStream(turns);

      expect(await foldWithMessageStream(await live(turns))).toStrictEqual(expected);
      expect(await foldWithMessageStream(await fromHistory(turns))).toStrictEqual(expected);

      // The fold is worth comparing: it holds the signature, the parsed tool
      // input and the citation.
      expect(expected).toMatchObject([
        {
          content: [
            { type: 'thinking', thinking: 'The user wants the weather.', signature: 'EqQBCkYIBxgCKkA=' },
            { type: 'text', text: 'Let me check London.' },
            { type: 'tool_use', id: 'toolu_1', input: { city: 'London' } },
          ],
          stop_reason: 'tool_use',
        },
        {
          content: [
            { type: 'redacted_thinking' },
            { type: 'server_tool_use', input: { query: 'London weather' } },
            { type: 'web_search_tool_result' },
            { type: 'text', text: 'It is 12°C and cloudy.', citations: [citation] },
          ],
          stop_reason: 'end_turn',
        },
      ]);
    });

    it('rejects for a Message an error interrupts, and ignores an error after a Message has finished', async () => {
      // An error that arrives while a Message is streaming rejects the fold with the API's error message.
      await expect(foldWithMessageStream(await live(failedTurn))).rejects.toThrow('Overloaded');

      // With no reply streaming, an error fails nothing.
      const error = at(failedTurn, failedTurn.length - 1);

      expect(await foldWithMessageStream([...toolTurn, error])).toStrictEqual(await foldWithMessageStream(toolTurn));
    });

    it('builds the same Message when a citation or signature arrives ahead of the text before it', async () => {
      // A plain publish can reach a subscriber ahead of an append Ably still
      // holds, so the signature and the citation can overtake their block's text.
      const turns = [...toolTurn, ...searchTurn];
      const wire = await deliveriesThrough(adapterOn, turns);

      // The signature (4) moves ahead of the thinking deltas (2, 3), and the
      // citation ahead of the text delta before it.
      const citationAt = toolTurn.length + 10;
      wire.splice(2, 0, ...wire.splice(4, 1));
      wire.splice(citationAt - 1, 0, ...wire.splice(citationAt, 1));

      expect(await foldWithMessageStream(eventsOf(wire))).toStrictEqual(await foldWithMessageStream(turns));
    });
  });

  describe('its operations', () => {
    const open = { streams: [{ key: '0', serial: 'serial-1' }] };

    it('send publishes a whole event and refuses a delta', async () => {
      const channel = createMockChannel();
      const adapter = anthropicAdapter(channel);
      await expect(adapter.send(at(toolTurn, 0))).resolves.toEqual({ serial: 'serial-1' });
      await expect(adapter.send(streamedDelta('a'))).rejects.toBeErrorInfoWithCode(ErrorCode.InvalidArgument);
      expect(channel.writes.map((w) => w.kind)).toEqual(['publish']);
    });

    it('pipe and pipeEach each write a stream and let go of it', async () => {
      const channel = createMockChannel();
      const adapter = anthropicAdapter(channel);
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
      const writer = anthropicAdapter(channel).newWriter();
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
      const adapter = anthropicAdapter(channel);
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
      const adapter = anthropicAdapter(channel, { headers: { turn: 't1' } });
      await adapter.pipe(streamOf(at(toolTurn, 0), streamedDelta('a')));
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
      const adapter = anthropicAdapter(channel, { headers: { turn: 't1', region: 'eu' } });
      await adapter.send(at(toolTurn, 0), { headers: { turn: 't2' } });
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
      const first = anthropicAdapter(channel).newWriter();
      first.write(streamedDelta('a'));
      const { serial: opened, handoff } = await first.close();
      const second = anthropicAdapter(channel).adoptWriter(handoff);
      second.write(streamedDelta('b'));
      await expect(second.flush()).resolves.toEqual({ serial: opened, handoff });
      expect(channel.getMessage).toHaveBeenCalledWith(opened);
      expect(channel.writes.filter((w) => w.kind === 'open')).toHaveLength(1);
      expect(channel.streams.at(-1)?.serial).toBe(opened);
      expect(channel.streams.at(-1)?.message.data).toEqual(streamedDelta('ab'));
    });
  });
});
