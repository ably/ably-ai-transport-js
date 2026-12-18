import type * as Ably from '@ably/pubsub-core';
import type { Responses } from 'openai/resources/responses/responses';
import { describe, expect, it } from 'vitest';

import type { ChannelWriter } from '../../../src/core/adapter/index.js';
import { ErrorCode } from '../../../src/errors.js';
import { openaiAdapter } from '../../../src/openai/adapter.js';
import { OPENAI_MESSAGE_NAME } from '../../../src/openai/codec/events.js';
import { openaiFormat } from '../../../src/openai/format.js';
import type { OpenAIEvent } from '../../../src/openai/index.js';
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
import { at, decodedOf, functionCall, message, textResponse, toolCallResponse } from './fixtures.js';

/**
 * The OpenAI adapter over a channel, as the wire helpers take it.
 * @param channel - The channel.
 * @returns The adapter.
 */
const adapterOn = (channel: ChannelWriter) => openaiAdapter(channel);

const written = async (events: OpenAIEvent[]) => writtenThrough(adapterOn, events);

const { publish, open, close, ended, ...writes } = writesNamed(OPENAI_MESSAGE_NAME);

/**
 * The mock channel's record of a later delta appending its text to the
 * stream's `delta`.
 * @param serial - The message's serial.
 * @param text - The appended text.
 * @returns The write.
 */
const patch = (serial: string, text: string) => writes.patch(serial, '/delta', text);

/**
 * A function call's arguments delta.
 * @param itemId - The function call's item id.
 * @param text - The delta's text.
 * @returns The event.
 */
const argumentsDelta = (itemId: string, text: string): OpenAIEvent => ({
  type: 'response.function_call_arguments.delta',
  item_id: itemId,
  output_index: 0,
  delta: text,
  sequence_number: 1,
});

/**
 * The data of the one message a fresh adapter publishes for an event.
 * @param event - The event.
 * @returns The message data.
 */
const publishedData = async (event: OpenAIEvent): Promise<unknown> => {
  const { channel } = await written([event]);
  expect(channel.writes.map((w) => w.kind)).toEqual(['publish']);
  const data: unknown = channel.publishCalls[0]?.data;
  return data;
};

const eventsOf = (deliveries: Ably.InboundMessage[]): OpenAIEvent[] => eventsRead(deliveries, openaiFormat);

/**
 * A response's events with the later deltas of each stream carrying the
 * first delta's sequence number, as a patch does: it carries only the text.
 * @param events - The events as the subscriber reads them whole.
 * @param laterDeltas - The positions of the later deltas, and the first delta of each.
 * @returns The events a live subscriber rebuilds.
 */
const withOpenerSequence = (events: OpenAIEvent[], laterDeltas: [number, number][]): OpenAIEvent[] =>
  events.map((event, index) => {
    const pair = laterDeltas.find(([later]) => later === index);
    const opener = pair === undefined ? undefined : at(events, pair[1]);
    return opener === undefined || !('sequence_number' in opener)
      ? event
      : { ...event, sequence_number: opener.sequence_number };
  });

/**
 * A delta of one stream, for the tests of the adapter's operations.
 * @param text - The delta's text.
 * @returns The event.
 */
const streamedDelta = (text: string): OpenAIEvent => argumentsDelta('fc_1', text);

describe('the OpenAI agent adapter', () => {
  describe('what each event becomes', () => {
    it('streams a function call’s arguments under the item id and publishes the rest whole', async () => {
      const { channel, serials } = await written(toolCallResponse);
      // A plain publish carries the whole event as the message data, with the
      // text the deltas streamed sent empty; a later delta carries its text,
      // appended.
      const expected = decodedOf(toolCallResponse);
      expect(channel.writes).toEqual([
        publish('serial-1', expected[0]),
        open('serial-2', at(toolCallResponse, 2)),
        patch('serial-2', '"London"}'),
        ended('serial-2'),
        close('serial-2'),
        publish('serial-3', expected[3]),
        publish('serial-4', expected[4]),
        publish('serial-5', expected[5]),
      ]);
      expect(serials).toEqual([undefined, 'serial-1', 'serial-2', 'serial-2', 'serial-3', 'serial-4', 'serial-5']);
    });

    it('keeps two function calls’ arguments apart by item id', async () => {
      const { channel, serials } = await written([
        argumentsDelta('fc_1', '{"a":'),
        argumentsDelta('fc_2', '{"b":'),
        argumentsDelta('fc_1', '1}'),
        argumentsDelta('fc_2', '2}'),
      ]);
      expect(channel.writes).toEqual([
        open('serial-1', argumentsDelta('fc_1', '{"a":')),
        open('serial-2', argumentsDelta('fc_2', '{"b":')),
        patch('serial-1', '1}'),
        patch('serial-2', '2}'),
      ]);
      expect(serials).toEqual(['serial-1', 'serial-2', 'serial-1', 'serial-2']);
    });

    it('empties the text a closer repeats and keeps the rest of the event, in the message data', async () => {
      expect(await publishedData(at(textResponse, 5))).toEqual({ ...at(textResponse, 5), text: '' });
      expect(await publishedData(at(toolCallResponse, 4))).toMatchObject({ arguments: '', name: 'weather' });
    });

    it('empties a finished item’s streamed text and keeps what the deltas could not carry', async () => {
      const annotations: Responses.ResponseOutputText['annotations'] = [
        { type: 'url_citation', url: 'https://example.com', title: 'Example', start_index: 0, end_index: 5 },
      ];
      const logprobs: Responses.ResponseOutputText['logprobs'] = [
        { token: 'It', logprob: -0.1, bytes: [], top_logprobs: [] },
      ];
      const encoded = await publishedData({
        type: 'response.output_item.done',
        output_index: 0,
        sequence_number: 9,
        item: {
          ...message,
          status: 'completed',
          content: [
            { type: 'output_text', text: 'It is 21°C', annotations, logprobs },
            { type: 'refusal', refusal: 'I cannot help with that' },
          ],
        },
      });
      expect(encoded).toEqual({
        type: 'response.output_item.done',
        output_index: 0,
        sequence_number: 9,
        item: {
          ...message,
          status: 'completed',
          content: [
            { type: 'output_text', text: '', annotations, logprobs },
            { type: 'refusal', refusal: '' },
          ],
        },
      });
    });

    it('empties a reasoning item’s summary and content text and keeps its encrypted content', async () => {
      const done: OpenAIEvent = {
        type: 'response.output_item.done',
        output_index: 0,
        sequence_number: 9,
        item: {
          id: 'rs_1',
          type: 'reasoning',
          status: 'completed',
          summary: [{ type: 'summary_text', text: 'thinking' }],
          content: [{ type: 'reasoning_text', text: 'step by step' }],
          encrypted_content: 'opaque',
        },
      };
      expect(await publishedData(done)).toEqual({
        ...done,
        item: {
          id: 'rs_1',
          type: 'reasoning',
          status: 'completed',
          summary: [{ type: 'summary_text', text: '' }],
          content: [{ type: 'reasoning_text', text: '' }],
          encrypted_content: 'opaque',
        },
      });
    });

    it('carries a finished item of another type whole, since nothing of it streamed', async () => {
      const item: Responses.ResponseOutputItem = {
        id: 'fs_1',
        type: 'file_search_call',
        status: 'completed',
        queries: ['weather in London'],
      };
      const event: OpenAIEvent = { type: 'response.output_item.done', output_index: 0, item, sequence_number: 9 };
      expect(await publishedData(event)).toEqual(event);
    });

    it('empties the terminal response’s output and keeps its status and usage', async () => {
      // CAST: the suites read only the fields asserted below; a minimal stub stands in for the full shape.
      const response = {
        id: 'resp_9',
        status: 'completed',
        output: [{ ...functionCall, arguments: '{"city":"London"}', status: 'completed' }],
        usage: { input_tokens: 3, output_tokens: 7, total_tokens: 10 },
      } as unknown as Responses.Response;
      for (const type of ['response.completed', 'response.incomplete', 'response.failed'] as const) {
        // CAST: the three terminal events share the shape the adapter reads.
        const event = { type, response, sequence_number: 9 } as OpenAIEvent;
        expect(await publishedData(event)).toEqual({
          type,
          sequence_number: 9,
          response: {
            id: 'resp_9',
            status: 'completed',
            output: [],
            usage: { input_tokens: 3, output_tokens: 7, total_tokens: 10 },
          },
        });
      }
    });

    it('streams a content part’s deltas under its item and slot, with the opener and closer as plain publishes', async () => {
      const expected = decodedOf(textResponse);
      const { channel, serials } = await written(textResponse);
      expect(channel.writes).toEqual([
        publish('serial-1', expected[0]),
        publish('serial-2', expected[1]),
        open('serial-3', at(textResponse, 3)),
        patch('serial-3', ' in London.'),
        ended('serial-3'),
        close('serial-3'),
        publish('serial-4', expected[4]),
        publish('serial-5', expected[5]),
        publish('serial-6', expected[6]),
        publish('serial-7', expected[7]),
      ]);
      expect(serials).toEqual([
        undefined,
        'serial-1',
        'serial-2',
        'serial-3',
        'serial-3',
        'serial-4',
        'serial-5',
        'serial-6',
        'serial-7',
      ]);
    });

    it('streams a refusal and reasoning text under the content part’s slot, ended by their done events', async () => {
      const slot = { item_id: 'msg_1', output_index: 0, content_index: 1 };
      const refusal: OpenAIEvent = { type: 'response.refusal.delta', ...slot, delta: 'No', sequence_number: 1 };
      const refused: OpenAIEvent = { type: 'response.refusal.done', ...slot, refusal: 'No', sequence_number: 2 };
      const reasoning: OpenAIEvent = {
        type: 'response.reasoning_text.delta',
        ...slot,
        delta: 'hmm',
        sequence_number: 3,
      };
      const reasoned: OpenAIEvent = { type: 'response.reasoning_text.done', ...slot, text: 'hmm', sequence_number: 4 };
      const otherSlot: OpenAIEvent = {
        type: 'response.output_text.delta',
        ...slot,
        content_index: 0,
        delta: 'Hi',
        logprobs: [],
        sequence_number: 1,
      };
      const { channel } = await written([refusal, otherSlot, refusal, refused, reasoning, reasoning, reasoned]);
      expect(channel.writes).toEqual([
        open('serial-1', refusal),
        open('serial-2', otherSlot),
        patch('serial-1', 'No'),
        ended('serial-1'),
        close('serial-1'),
        publish('serial-3', { ...refused, refusal: '' }),
        open('serial-4', reasoning),
        patch('serial-4', 'hmm'),
        ended('serial-4'),
        close('serial-4'),
        publish('serial-5', { ...reasoned, text: '' }),
      ]);
    });

    it('streams a reasoning summary’s deltas under its item and slot, ended by its done event', async () => {
      const summary = { item_id: 'rs_1', output_index: 0, summary_index: 0 };
      const added: OpenAIEvent = {
        type: 'response.reasoning_summary_part.added',
        ...summary,
        part: { type: 'summary_text', text: '' },
        sequence_number: 1,
      };
      const delta: OpenAIEvent = {
        type: 'response.reasoning_summary_text.delta',
        ...summary,
        delta: 'thinking',
        sequence_number: 2,
      };
      const done: OpenAIEvent = {
        type: 'response.reasoning_summary_text.done',
        ...summary,
        text: 'thinking',
        sequence_number: 3,
      };
      const partDone: OpenAIEvent = {
        type: 'response.reasoning_summary_part.done',
        ...summary,
        part: { type: 'summary_text', text: 'thinking' },
        sequence_number: 4,
      };
      const contentSlot: OpenAIEvent = {
        type: 'response.reasoning_text.delta',
        item_id: 'rs_1',
        output_index: 0,
        content_index: 0,
        delta: 'step',
        sequence_number: 2,
      };
      const nextSummary: OpenAIEvent = { ...delta, summary_index: 1 };
      const { channel } = await written([added, delta, contentSlot, nextSummary, delta, done, partDone]);
      expect(channel.writes).toEqual([
        publish('serial-1', added),
        open('serial-2', delta),
        open('serial-3', contentSlot),
        open('serial-4', nextSummary),
        patch('serial-2', 'thinking'),
        ended('serial-2'),
        close('serial-2'),
        publish('serial-5', { ...done, text: '' }),
        publish('serial-6', { ...partDone, part: { type: 'summary_text', text: '' } }),
      ]);
    });

    it('carries a delta’s other fields in the message data, arrays as they are, with no headers', async () => {
      const { channel } = await written([at(textResponse, 3)]);
      expect(channel.writes).toEqual([
        open('serial-1', {
          type: 'response.output_text.delta',
          item_id: 'msg_1',
          output_index: 0,
          content_index: 0,
          logprobs: [],
          sequence_number: 3,
          delta: 'It is 21°C',
        }),
      ]);
      expect(eventsOf(await deliveriesThrough(adapterOn, [at(textResponse, 3)]))).toStrictEqual([at(textResponse, 3)]);
    });

    it('starts a stream afresh with the event that opens it: one cut off before its done event is closed, and the next deltas open a message of their own', async () => {
      const summary = { item_id: 'rs_1', output_index: 0, summary_index: 0 };
      const streams: [OpenAIEvent, OpenAIEvent][] = [
        [at(toolCallResponse, 1), at(toolCallResponse, 2)],
        [at(textResponse, 2), at(textResponse, 3)],
        [
          {
            type: 'response.reasoning_summary_part.added',
            ...summary,
            part: { type: 'summary_text', text: '' },
            sequence_number: 1,
          },
          { type: 'response.reasoning_summary_text.delta', ...summary, delta: 'thinking', sequence_number: 2 },
        ],
      ];
      for (const [opener, delta] of streams) {
        const { channel } = await written([delta, opener, delta]);
        expect(channel.writes).toEqual([
          open('serial-1', delta),
          ended('serial-1', 'aborted'),
          close('serial-1'),
          publish('serial-2', opener),
          open('serial-3', delta),
        ]);
      }
    });

    it('publishes nothing for the response openers', async () => {
      const openers = (['response.created', 'response.in_progress', 'response.queued'] as const).map(
        // CAST: a minimal opener; the adapter reads nothing off the response.
        (type): OpenAIEvent => ({ type, response: {} as Responses.Response, sequence_number: 0 }),
      );
      const { channel, serials } = await written(openers);
      expect(serials).toEqual([undefined, undefined, undefined]);
      expect(channel.writes).toEqual([]);
    });

    it('publishes an output item that is not a function call as a plain event, whole in the message data', async () => {
      const { channel } = await written([at(textResponse, 1)]);
      expect(channel.writes).toEqual([publish('serial-1', at(textResponse, 1))]);
    });

    it('publishes input items and an error as the message data', async () => {
      const items: Responses.ResponseInputItem[] = [{ role: 'user', content: 'What is the weather?' }];
      const input: OpenAIEvent = { type: 'input', items };
      const error: OpenAIEvent = {
        type: 'error',
        code: 'server_error',
        message: 'boom',
        // eslint-disable-next-line unicorn/no-null -- the API sends a null param when the error names none
        param: null,
        sequence_number: 1,
      };
      const { channel } = await written([input, error]);
      expect(channel.writes).toEqual([publish('serial-1', input), publish('serial-2', error)]);
    });

    it('streams a hosted tool’s code, input or arguments under its item id and empties the repeat in its closer', async () => {
      const streams: { delta: OpenAIEvent; done: OpenAIEvent; field: string }[] = [
        {
          delta: {
            type: 'response.code_interpreter_call_code.delta',
            item_id: 'ci_1',
            output_index: 0,
            delta: 'print(',
            sequence_number: 1,
          },
          done: {
            type: 'response.code_interpreter_call_code.done',
            item_id: 'ci_1',
            output_index: 0,
            code: 'print(1)',
            sequence_number: 2,
          },
          field: 'code',
        },
        {
          delta: {
            type: 'response.custom_tool_call_input.delta',
            item_id: 'ct_1',
            output_index: 0,
            delta: '{"q":',
            sequence_number: 1,
          },
          done: {
            type: 'response.custom_tool_call_input.done',
            item_id: 'ct_1',
            output_index: 0,
            input: '{"q":1}',
            sequence_number: 2,
          },
          field: 'input',
        },
        {
          delta: {
            type: 'response.mcp_call_arguments.delta',
            item_id: 'mcp_1',
            output_index: 0,
            delta: '{"a":',
            sequence_number: 1,
          },
          done: {
            type: 'response.mcp_call_arguments.done',
            item_id: 'mcp_1',
            output_index: 0,
            arguments: '{"a":1}',
            sequence_number: 2,
          },
          field: 'arguments',
        },
      ];
      const deltas = streams.map((stream) => stream.delta);
      const { channel } = await written([...deltas, ...deltas, ...streams.map((stream) => stream.done)]);
      expect(channel.writes).toEqual([
        ...deltas.map((delta, i) => open(`serial-${String(i + 1)}`, delta)),
        ...deltas.map((delta, i) => patch(`serial-${String(i + 1)}`, 'delta' in delta ? delta.delta : '')),
        ...streams.flatMap(({ done, field }, i) => [
          ended(`serial-${String(i + 1)}`),
          close(`serial-${String(i + 1)}`),
          publish(`serial-${String(i + 4)}`, { ...done, [field]: '' }),
        ]),
      ]);
    });

    it('publishes an audio delta, a transcript delta and a partial image whole, one message each', async () => {
      const events: OpenAIEvent[] = [
        { type: 'response.audio.delta', delta: 'AAAA', sequence_number: 1 },
        { type: 'response.audio.transcript.delta', delta: 'Hello', sequence_number: 2 },
        {
          type: 'response.image_generation_call.partial_image',
          item_id: 'ig_1',
          output_index: 0,
          partial_image_index: 0,
          partial_image_b64: 'iVBOR',
          sequence_number: 3,
        },
      ];
      const { channel } = await written(events);
      // No stream key exists for these, so each is a plain publish carrying
      // the whole event as the message data.
      expect(channel.writes).toEqual(events.map((e, i) => publish(`serial-${String(i + 1)}`, e)));
    });

    it('empties the streamed field of a finished hosted-tool item', async () => {
      // CAST: minimal items carrying the fields the adapter empties; it reads `type` and one field.
      const items = [
        { id: 'ci_1', type: 'code_interpreter_call', code: 'print(1)', status: 'completed' },
        { id: 'ct_1', type: 'custom_tool_call', call_id: 'c', name: 't', input: '{"q":1}' },
        { id: 'mcp_1', type: 'mcp_call', name: 't', server_label: 's', arguments: '{"a":1}' },
      ] as unknown as Responses.ResponseOutputItem[];
      const emptied = [
        { id: 'ci_1', type: 'code_interpreter_call', code: '', status: 'completed' },
        { id: 'ct_1', type: 'custom_tool_call', call_id: 'c', name: 't', input: '' },
        { id: 'mcp_1', type: 'mcp_call', name: 't', server_label: 's', arguments: '' },
      ];
      const { channel } = await written(
        items.map(
          (item): OpenAIEvent => ({ type: 'response.output_item.done', output_index: 0, item, sequence_number: 9 }),
        ),
      );
      expect(channel.writes).toEqual(
        emptied.map((item, i) =>
          publish(`serial-${String(i + 1)}`, {
            type: 'response.output_item.done',
            output_index: 0,
            item,
            sequence_number: 9,
          }),
        ),
      );
    });

    it('empties the text a finished part repeats and keeps its annotations, in the message data', async () => {
      expect(await publishedData(at(textResponse, 6))).toEqual({
        ...at(textResponse, 6),
        part: { type: 'output_text', text: '', annotations: [] },
      });
    });

    it('rejects for an event type outside the union and writes nothing', async () => {
      const channel = createMockChannel();
      const adapter = openaiAdapter(channel);
      // CAST: an event outside the union, to exercise the unlisted-type path.
      const rogue = { type: 'response.not_a_thing' } as unknown as OpenAIEvent;
      await expect(adapter.send(rogue)).rejects.toBeErrorInfo({
        code: ErrorCode.InvalidArgument,
        message: "unable to send; unknown type 'response.not_a_thing'",
      });
      expect(channel.writes).toEqual([]);
    });
  });

  describe('on the wire', () => {
    it('round-trips both responses event for event, a later delta carrying the first delta’s other fields', async () => {
      expect(eventsOf(await deliveriesThrough(adapterOn, toolCallResponse))).toStrictEqual(
        withOpenerSequence(decodedOf(toolCallResponse), [[2, 1]]),
      );
      expect(eventsOf(await deliveriesThrough(adapterOn, textResponse))).toStrictEqual(
        withOpenerSequence(decodedOf(textResponse), [[3, 2]]),
      );
    });

    it('reads the same events when every patch arrives instead as a whole update of its message', async () => {
      for (const response of [toolCallResponse, textResponse]) {
        const deliveries = await deliveriesThrough(adapterOn, response);
        const updates = asWholeUpdates(deliveries);

        expect(deliveries.map((d) => d.action)).toContain('message.patch');
        expect(updates.map((d) => d.action)).not.toContain('message.patch');
        expect(eventsOf(updates)).toStrictEqual(eventsOf(deliveries));
      }
    });

    it('reads back history as the sequence the agent produced, with the text deltas joined', async () => {
      const decoded = eventsOf(historyOf(await deliveriesThrough(adapterOn, textResponse)));
      const expected = decodedOf(textResponse);
      // The message the deltas share keeps the first delta's fields, so the
      // joined delta reads back with the first delta's sequence number.
      expect(decoded).toStrictEqual([
        at(expected, 0),
        at(expected, 1),
        { ...at(expected, 2), delta: 'It is 21°C in London.' },
        ...expected.slice(4),
      ]);
    });

    it('round-trips the input items', async () => {
      const items: Responses.ResponseInputItem[] = [
        { type: 'function_call_output', call_id: 'call_1', output: '{"temp":21}' },
      ];
      expect(eventsOf(await deliveriesThrough(adapterOn, [{ type: 'input', items }]))).toStrictEqual([
        { type: 'input', items },
      ]);
    });

    it('reads a late joiner’s full-content update as one delta carrying the text so far', async () => {
      const [, opener, first, second] = await deliveriesThrough(adapterOn, textResponse.slice(0, 5));
      if (opener === undefined || first === undefined || second === undefined) throw new Error('fixture');
      // The first delta opened the message the second appends to; the update
      // the joiner receives is on that message.
      expect(second.serial).toBe(first.serial);
      const [update] = historyOf([first, second]);
      if (update === undefined) throw new Error('fixture');
      expect(update.action).toBe('message.update');
      expect(eventsOf([update])).toEqual([
        {
          type: 'response.output_text.delta',
          item_id: 'msg_1',
          output_index: 0,
          content_index: 0,
          logprobs: [],
          delta: 'It is 21°C in London.',
          sequence_number: 3,
        },
      ]);
    });

    it('delivers a create per message, a patch per later delta on the serial the first delta opened, and an update that ends the stream', async () => {
      const deliveries = await deliveriesThrough(adapterOn, textResponse);
      expect(deliveries.map((d) => d.name)).toEqual(Array.from({ length: 9 }, () => OPENAI_MESSAGE_NAME));
      expect(deliveries.map((d) => d.action)).toEqual([
        'message.create',
        'message.create',
        'message.create',
        'message.patch',
        'message.update',
        'message.create',
        'message.create',
        'message.create',
        'message.create',
      ]);
      expect(deliveries[3]?.serial).toBe(deliveries[2]?.serial);
      expect(deliveries[3]?.patches).toEqual({ data: [{ op: 'append', path: '/delta', data: ' in London.' }] });
    });
  });

  describe('its operations', () => {
    const open = { streams: [{ key: 'fc_1', serial: 'serial-1' }] };

    it('send publishes a whole event and refuses a delta', async () => {
      const channel = createMockChannel();
      const adapter = openaiAdapter(channel);
      await expect(adapter.send(at(toolCallResponse, 1))).resolves.toEqual({ serial: 'serial-1' });
      await expect(adapter.send(streamedDelta('a'))).rejects.toBeErrorInfoWithCode(ErrorCode.InvalidArgument);
      expect(channel.writes.map((w) => w.kind)).toEqual(['publish']);
    });

    it('pipe and pipeEach each write a stream and let go of it', async () => {
      const channel = createMockChannel();
      const adapter = openaiAdapter(channel);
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
      const writer = openaiAdapter(channel).newWriter();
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
      const adapter = openaiAdapter(channel);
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
      const adapter = openaiAdapter(channel, { headers: { turn: 't1' } });
      await adapter.pipe(streamOf(at(toolCallResponse, 1), streamedDelta('a')));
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
      const adapter = openaiAdapter(channel, { headers: { turn: 't1', region: 'eu' } });
      await adapter.send(at(toolCallResponse, 1), { headers: { turn: 't2' } });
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
      const first = openaiAdapter(channel).newWriter();
      first.write(streamedDelta('a'));
      const { serial: opened, handoff } = await first.close();
      const second = openaiAdapter(channel).adoptWriter(handoff);
      second.write(streamedDelta('b'));
      await expect(second.flush()).resolves.toEqual({ serial: opened, handoff });
      expect(channel.getMessage).toHaveBeenCalledWith(opened);
      expect(channel.writes.filter((w) => w.kind === 'open')).toHaveLength(1);
      expect(channel.streams.at(-1)?.serial).toBe(opened);
      expect(channel.streams.at(-1)?.message.data).toEqual(streamedDelta('ab'));
    });
  });
});
