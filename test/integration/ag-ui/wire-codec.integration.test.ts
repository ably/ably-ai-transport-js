/**
 * The AG-UI codec over a real Ably channel.
 *
 * An agent pipes a run, and a subscriber decodes every event in order and
 * merges them with AG-UI's own reducer. These tests need the platform because
 * the argument and text streams are appends, and history returns each
 * stream's deltas as one message with the text joined, which the reducer must
 * still accept.
 */

import type * as Ably from '@ably/pubsub-core';
import type * as AGUI from '@ag-ui/core';
import { EventType } from '@ag-ui/core';
import { afterEach, describe, expect, it } from 'vitest';

import { agUiAdapter, agUiDecoder } from '../../../src/ag-ui/index.js';
import type { AgentAdapter } from '../../../src/core/legacy-adapter/index.js';
import {
  chunkRun,
  decodedOf,
  history,
  messagesSnapshot,
  prompt,
  reasoningRun,
  runInput,
  textRun,
  toolRun,
  withRawEvents,
} from '../../ag-ui/codec/fixtures.js';
import { foldWithAGUIReducer } from '../../helper/ag-ui-fold.js';
import { uniqueChannelName } from '../../helper/identifier.js';
import { streamOf } from '../../helper/legacy-test-codec.js';
import { closeAllClients, pubsubClient } from '../../helper/pubsub-client.js';
import { createDeliveryRecorder, drainHistory } from '../legacy-helpers.js';

const adapterOn = (name: string): AgentAdapter<AGUI.Event> => agUiAdapter(pubsubClient().channels.get(name));

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

/** The Ably fields of one message a test asserts, with its serials labelled. */
interface WireMessage {
  action: string | undefined;
  serial: string | undefined;
  name: string | undefined;
  data: unknown;
  extras: unknown;
}

/**
 * The Ably messages a subscriber received, as the fields a test asserts. Each
 * serial is replaced by a label in the order it first appears (`s1`, `s2`, …),
 * the serial under `extras.ai.ends` included, so the assertion states which
 * messages share a serial and which serial an end refers to, without the
 * values the platform allocates.
 * @param messages - The messages, in the order they were received or stored.
 * @returns The labelled fields.
 */
const wireOf = (messages: Ably.InboundMessage[]): WireMessage[] => {
  const labels = new Map<string, string>();
  const label = (serial: string): string => {
    const known = labels.get(serial);
    if (known !== undefined) return known;
    const next = `s${String(labels.size + 1)}`;
    labels.set(serial, next);
    return next;
  };
  return messages.map((m) => {
    const extras: unknown = m.extras;
    const serial = m.serial === undefined ? undefined : label(m.serial);
    const labelled =
      isRecord(extras) && isRecord(extras.ai) && typeof extras.ai.ends === 'string'
        ? { ...extras, ai: { ...extras.ai, ends: label(extras.ai.ends) } }
        : extras;
    return { action: m.action, serial, name: m.name, data: m.data as unknown, extras: labelled };
  });
};

const finished = (deliveries: { event?: AGUI.Event }[]): number =>
  deliveries.filter((d) => d.event?.type === EventType.RUN_FINISHED).length;

describe('AG-UI codec over Ably', () => {
  afterEach(() => {
    closeAllClients();
  });

  it('streams a tool-calling run, event for event, and merges it with AG-UI’s reducer', async () => {
    const name = uniqueChannelName('ag-ui');
    const agent = adapterOn(name);
    const clientChannel = pubsubClient().channels.get(name);
    const clientDecoder = agUiDecoder();
    const recorder = createDeliveryRecorder<AGUI.Event>();
    clientDecoder.onEvent(recorder.record);
    await clientChannel.subscribe(clientDecoder.receive);

    const piped = await agent.pipe(streamOf(...toolRun), { headers: { runId: 'r2' } });
    await recorder.waitFor((d) => finished(d) === 1);

    expect(recorder.events()).toStrictEqual(toolRun);
    expect(recorder.deliveries.at(-1)?.message.serial).toBe(piped.lastPublishSerial);
    // Live, the argument deltas share one message: the first creates it and
    // the second appends its fragment on the same serial. The start, the end
    // and the result are each a message of their own. The end carries the
    // serial it ends, and every message the pipe wrote carries the caller's
    // header.
    expect(wireOf(recorder.deliveries.map((d) => d.message))).toStrictEqual([
      {
        action: 'message.create',
        serial: 's1',
        name: 'ai',
        data: { type: 'RUN_STARTED', threadId: 'th1', runId: 'r2' },
        extras: { ai: { codec: 'ag-ui-events', type: 'RUN_STARTED' }, headers: { runId: 'r2' } },
      },
      {
        action: 'message.create',
        serial: 's2',
        name: 'ai',
        data: { type: 'TOOL_CALL_START', toolCallId: 't1', toolCallName: 'weather', parentMessageId: 'm2' },
        extras: { ai: { codec: 'ag-ui-events', type: 'TOOL_CALL_START' }, headers: { runId: 'r2' } },
      },
      {
        action: 'message.create',
        serial: 's3',
        name: 'ai',
        data: '{"city":',
        extras: {
          ai: {
            codec: 'ag-ui-events',
            type: 'TOOL_CALL_ARGS',
            stream: true,
            fields: { type: 'TOOL_CALL_ARGS', toolCallId: 't1' },
          },
          headers: { runId: 'r2' },
        },
      },
      {
        action: 'message.append',
        serial: 's3',
        name: 'ai',
        data: '"London"}',
        extras: {
          ai: {
            codec: 'ag-ui-events',
            type: 'TOOL_CALL_ARGS',
            stream: true,
            fields: { type: 'TOOL_CALL_ARGS', toolCallId: 't1' },
          },
          headers: { runId: 'r2' },
        },
      },
      {
        action: 'message.create',
        serial: 's4',
        name: 'ai',
        data: { type: 'TOOL_CALL_END', toolCallId: 't1' },
        extras: { ai: { codec: 'ag-ui-events', type: 'TOOL_CALL_END', ends: 's3' }, headers: { runId: 'r2' } },
      },
      {
        action: 'message.create',
        serial: 's5',
        name: 'ai',
        data: { type: 'TOOL_CALL_RESULT', messageId: 'tm1', toolCallId: 't1', content: '{"temp":21}', role: 'tool' },
        extras: { ai: { codec: 'ag-ui-events', type: 'TOOL_CALL_RESULT' }, headers: { runId: 'r2' } },
      },
      {
        action: 'message.create',
        serial: 's6',
        name: 'ai',
        data: { type: 'RUN_FINISHED', threadId: 'th1', runId: 'r2' },
        extras: { ai: { codec: 'ag-ui-events', type: 'RUN_FINISHED' }, headers: { runId: 'r2' } },
      },
    ]);

    // History stores the argument message once, with the fragments joined,
    // as the update the appends made of it.
    const stored = await drainHistory(pubsubClient().channels.get(name), agUiDecoder());
    expect(wireOf(stored.map((d) => d.message))).toStrictEqual([
      {
        action: 'message.create',
        serial: 's1',
        name: 'ai',
        data: { type: 'RUN_STARTED', threadId: 'th1', runId: 'r2' },
        extras: { ai: { codec: 'ag-ui-events', type: 'RUN_STARTED' }, headers: { runId: 'r2' } },
      },
      {
        action: 'message.create',
        serial: 's2',
        name: 'ai',
        data: { type: 'TOOL_CALL_START', toolCallId: 't1', toolCallName: 'weather', parentMessageId: 'm2' },
        extras: { ai: { codec: 'ag-ui-events', type: 'TOOL_CALL_START' }, headers: { runId: 'r2' } },
      },
      {
        action: 'message.update',
        serial: 's3',
        name: 'ai',
        data: '{"city":"London"}',
        extras: {
          ai: {
            codec: 'ag-ui-events',
            type: 'TOOL_CALL_ARGS',
            stream: true,
            fields: { type: 'TOOL_CALL_ARGS', toolCallId: 't1' },
          },
          headers: { runId: 'r2' },
        },
      },
      {
        action: 'message.create',
        serial: 's4',
        name: 'ai',
        data: { type: 'TOOL_CALL_END', toolCallId: 't1' },
        extras: { ai: { codec: 'ag-ui-events', type: 'TOOL_CALL_END', ends: 's3' }, headers: { runId: 'r2' } },
      },
      {
        action: 'message.create',
        serial: 's5',
        name: 'ai',
        data: { type: 'TOOL_CALL_RESULT', messageId: 'tm1', toolCallId: 't1', content: '{"temp":21}', role: 'tool' },
        extras: { ai: { codec: 'ag-ui-events', type: 'TOOL_CALL_RESULT' }, headers: { runId: 'r2' } },
      },
      {
        action: 'message.create',
        serial: 's6',
        name: 'ai',
        data: { type: 'RUN_FINISHED', threadId: 'th1', runId: 'r2' },
        extras: { ai: { codec: 'ag-ui-events', type: 'RUN_FINISHED' }, headers: { runId: 'r2' } },
      },
    ]);

    const messages = await foldWithAGUIReducer(recorder.events(), history);
    expect(messages.slice(history.length)).toStrictEqual([
      {
        id: 'm2',
        role: 'assistant',
        toolCalls: [{ id: 't1', type: 'function', function: { name: 'weather', arguments: '{"city":"London"}' } }],
      },
      { id: 'tm1', role: 'tool', toolCallId: 't1', content: '{"temp":21}' },
    ]);
  });

  it('reads a finished run from history with the deltas joined, and merges it into the messages a live subscriber built', async () => {
    const name = uniqueChannelName('ag-ui');
    const clientChannel = pubsubClient().channels.get(name);
    const clientDecoder = agUiDecoder();
    const recorder = createDeliveryRecorder<AGUI.Event>();
    clientDecoder.onEvent(recorder.record);
    await clientChannel.subscribe(clientDecoder.receive);
    await adapterOn(name).pipe(streamOf(...textRun));
    await recorder.waitFor((d) => finished(d) === 1);

    // Live, the three text deltas share one message: the first creates it
    // and the other two append their fragments on the same serial, each with
    // its own fields. The run's start carries its input whole, the prompt on
    // its messages included, and the end carries the serial it ends.
    expect(wireOf(recorder.deliveries.map((d) => d.message))).toStrictEqual([
      {
        action: 'message.create',
        serial: 's1',
        name: 'ai',
        data: {
          type: 'RUN_STARTED',
          threadId: 'th1',
          runId: 'r1',
          input: {
            threadId: 'th1',
            runId: 'r1',
            messages: [{ id: 'u1', role: 'user', content: 'What is the weather in London?' }],
            tools: [{ name: 'weather', description: 'The weather in a city' }],
            context: [{ description: 'units', value: 'metric' }],
            state: { step: 0 },
          },
        },
        extras: { ai: { codec: 'ag-ui-events', type: 'RUN_STARTED' } },
      },
      {
        action: 'message.create',
        serial: 's2',
        name: 'ai',
        data: { type: 'TEXT_MESSAGE_START', messageId: 'm1', role: 'assistant' },
        extras: { ai: { codec: 'ag-ui-events', type: 'TEXT_MESSAGE_START' } },
      },
      {
        action: 'message.create',
        serial: 's3',
        name: 'ai',
        data: 'It is ',
        extras: {
          ai: {
            codec: 'ag-ui-events',
            type: 'TEXT_MESSAGE_CONTENT',
            stream: true,
            fields: { type: 'TEXT_MESSAGE_CONTENT', messageId: 'm1', timestamp: 1 },
          },
        },
      },
      {
        action: 'message.append',
        serial: 's3',
        name: 'ai',
        data: '21°C in ',
        extras: {
          ai: {
            codec: 'ag-ui-events',
            type: 'TEXT_MESSAGE_CONTENT',
            stream: true,
            fields: { type: 'TEXT_MESSAGE_CONTENT', messageId: 'm1', timestamp: 2 },
          },
        },
      },
      {
        action: 'message.append',
        serial: 's3',
        name: 'ai',
        data: 'London.',
        extras: {
          ai: {
            codec: 'ag-ui-events',
            type: 'TEXT_MESSAGE_CONTENT',
            stream: true,
            fields: { type: 'TEXT_MESSAGE_CONTENT', messageId: 'm1', timestamp: 3 },
          },
        },
      },
      {
        action: 'message.create',
        serial: 's4',
        name: 'ai',
        data: { type: 'TEXT_MESSAGE_END', messageId: 'm1', metadata: { model: 'm-1' } },
        extras: { ai: { codec: 'ag-ui-events', type: 'TEXT_MESSAGE_END', ends: 's3' } },
      },
      {
        action: 'message.create',
        serial: 's5',
        name: 'ai',
        data: { type: 'RUN_FINISHED', threadId: 'th1', runId: 'r1' },
        extras: { ai: { codec: 'ag-ui-events', type: 'RUN_FINISHED' } },
      },
    ]);

    // History stores the text message once, as the update the appends made of
    // it: its data is the three fragments joined, and its extras are the last
    // append's, since an append replaces them. That message decodes to one
    // delta carrying the whole text.
    const stored = await drainHistory(pubsubClient().channels.get(name), agUiDecoder());
    expect(wireOf(stored.map((d) => d.message))).toStrictEqual([
      {
        action: 'message.create',
        serial: 's1',
        name: 'ai',
        data: {
          type: 'RUN_STARTED',
          threadId: 'th1',
          runId: 'r1',
          input: {
            threadId: 'th1',
            runId: 'r1',
            messages: [{ id: 'u1', role: 'user', content: 'What is the weather in London?' }],
            tools: [{ name: 'weather', description: 'The weather in a city' }],
            context: [{ description: 'units', value: 'metric' }],
            state: { step: 0 },
          },
        },
        extras: { ai: { codec: 'ag-ui-events', type: 'RUN_STARTED' } },
      },
      {
        action: 'message.create',
        serial: 's2',
        name: 'ai',
        data: { type: 'TEXT_MESSAGE_START', messageId: 'm1', role: 'assistant' },
        extras: { ai: { codec: 'ag-ui-events', type: 'TEXT_MESSAGE_START' } },
      },
      {
        action: 'message.update',
        serial: 's3',
        name: 'ai',
        data: 'It is 21°C in London.',
        extras: {
          ai: {
            codec: 'ag-ui-events',
            type: 'TEXT_MESSAGE_CONTENT',
            stream: true,
            fields: { type: 'TEXT_MESSAGE_CONTENT', messageId: 'm1', timestamp: 3 },
          },
        },
      },
      {
        action: 'message.create',
        serial: 's4',
        name: 'ai',
        data: { type: 'TEXT_MESSAGE_END', messageId: 'm1', metadata: { model: 'm-1' } },
        extras: { ai: { codec: 'ag-ui-events', type: 'TEXT_MESSAGE_END', ends: 's3' } },
      },
      {
        action: 'message.create',
        serial: 's5',
        name: 'ai',
        data: { type: 'RUN_FINISHED', threadId: 'th1', runId: 'r1' },
        extras: { ai: { codec: 'ag-ui-events', type: 'RUN_FINISHED' } },
      },
    ]);
    expect(stored.map((d) => d.event)).toStrictEqual([
      ...decodedOf(textRun).slice(0, 2),
      { ...textRun[4], delta: 'It is 21°C in London.' },
      ...textRun.slice(5),
    ]);

    const live = await foldWithAGUIReducer(recorder.events(), history);
    const fromHistory = await foldWithAGUIReducer(
      stored.flatMap((d) => (d.event === undefined ? [] : [d.event])),
      history,
    );
    expect(fromHistory).toStrictEqual(live);
    // The end event travels whole, so the metadata it carries reaches the message.
    expect(live.at(-1)).toStrictEqual({
      id: 'm1',
      role: 'assistant',
      content: 'It is 21°C in London.',
      metadata: { model: 'm-1' },
    });
  });

  it('carries the prompt on a run’s start to a client that did not send it, live and from history', async () => {
    const name = uniqueChannelName('ag-ui');
    const clientChannel = pubsubClient().channels.get(name);
    const clientDecoder = agUiDecoder();
    const recorder = createDeliveryRecorder<AGUI.Event>();
    clientDecoder.onEvent(recorder.record);
    await clientChannel.subscribe(clientDecoder.receive);
    await adapterOn(name).pipe(streamOf(...textRun));
    await recorder.waitFor((d) => finished(d) === 1);

    // The run's start arrives as the agent emitted it, with the prompt on its
    // input's messages, live and from history.
    const started: AGUI.Event = {
      type: EventType.RUN_STARTED,
      threadId: 'th1',
      runId: 'r1',
      input: { ...runInput, messages: [prompt] },
    };
    expect(recorder.events()[0]).toStrictEqual(started);
    const stored = await drainHistory(pubsubClient().channels.get(name), agUiDecoder());
    expect(stored[0]?.event).toStrictEqual(started);

    // A client that holds the conversation before the prompt shows the prompt.
    const reply = { id: 'm1', role: 'assistant', content: 'It is 21°C in London.', metadata: { model: 'm-1' } };
    const fromHistory = stored.flatMap((d) => (d.event === undefined ? [] : [d.event]));
    expect(await foldWithAGUIReducer(recorder.events(), history)).toStrictEqual([...history, prompt, reply]);
    expect(await foldWithAGUIReducer(fromHistory, history)).toStrictEqual([...history, prompt, reply]);
    // The client that sent the prompt holds it already. AG-UI's reducer adds a
    // message from a run's input only when the client holds none with that
    // id, so that client shows the prompt once.
    expect(await foldWithAGUIReducer(recorder.events(), [...history, prompt])).toStrictEqual([
      ...history,
      prompt,
      reply,
    ]);
  });

  it('carries each event’s rawEvent, live and from history', async () => {
    const name = uniqueChannelName('ag-ui');
    const clientChannel = pubsubClient().channels.get(name);
    const clientDecoder = agUiDecoder();
    const recorder = createDeliveryRecorder<AGUI.Event>();
    clientDecoder.onEvent(recorder.record);
    await clientChannel.subscribe(clientDecoder.receive);
    const run = withRawEvents(textRun);
    await adapterOn(name).pipe(streamOf(...run));
    await recorder.waitFor((d) => finished(d) === 1);

    // Live, every event arrives with its rawEvent, each text delta included.
    expect(recorder.events()).toStrictEqual(run);

    // History joins the text deltas into one, and an append replaces the
    // message's extras, so the joined delta carries the last delta's rawEvent.
    const stored = await drainHistory(pubsubClient().channels.get(name), agUiDecoder());
    expect(stored.map((d) => d.event)).toStrictEqual([
      ...run.slice(0, 2),
      { ...run[4], delta: 'It is 21°C in London.' },
      ...run.slice(5),
    ]);
  });

  it('streams a reasoning message and a text message under one id as two appended messages, live and from history', async () => {
    const name = uniqueChannelName('ag-ui');
    const clientChannel = pubsubClient().channels.get(name);
    const clientDecoder = agUiDecoder();
    const recorder = createDeliveryRecorder<AGUI.Event>();
    clientDecoder.onEvent(recorder.record);
    await clientChannel.subscribe(clientDecoder.receive);
    await adapterOn(name).pipe(streamOf(...reasoningRun));
    await recorder.waitFor((d) => finished(d) === 1);

    expect(recorder.events()).toStrictEqual(reasoningRun);

    // Live, the reasoning deltas and the text deltas interleave, and each
    // stream appends to its own message: the prefixes in the stream keys keep
    // one messageId's two streams on two serials.
    expect(wireOf(recorder.deliveries.map((d) => d.message))).toStrictEqual([
      {
        action: 'message.create',
        serial: 's1',
        name: 'ai',
        data: { type: 'RUN_STARTED', threadId: 'th1', runId: 'r3' },
        extras: { ai: { codec: 'ag-ui-events', type: 'RUN_STARTED' } },
      },
      {
        action: 'message.create',
        serial: 's2',
        name: 'ai',
        data: { type: 'REASONING_START', messageId: 'm3' },
        extras: { ai: { codec: 'ag-ui-events', type: 'REASONING_START' } },
      },
      {
        action: 'message.create',
        serial: 's3',
        name: 'ai',
        data: { type: 'REASONING_MESSAGE_START', messageId: 'm3', role: 'reasoning' },
        extras: { ai: { codec: 'ag-ui-events', type: 'REASONING_MESSAGE_START' } },
      },
      {
        action: 'message.create',
        serial: 's4',
        name: 'ai',
        data: 'The user ',
        extras: {
          ai: {
            codec: 'ag-ui-events',
            type: 'REASONING_MESSAGE_CONTENT',
            stream: true,
            fields: { type: 'REASONING_MESSAGE_CONTENT', messageId: 'm3' },
          },
        },
      },
      {
        action: 'message.create',
        serial: 's5',
        name: 'ai',
        data: { type: 'TEXT_MESSAGE_START', messageId: 'm3' },
        extras: { ai: { codec: 'ag-ui-events', type: 'TEXT_MESSAGE_START' } },
      },
      {
        action: 'message.create',
        serial: 's6',
        name: 'ai',
        data: 'Let me ',
        extras: {
          ai: {
            codec: 'ag-ui-events',
            type: 'TEXT_MESSAGE_CONTENT',
            stream: true,
            fields: { type: 'TEXT_MESSAGE_CONTENT', messageId: 'm3' },
          },
        },
      },
      {
        action: 'message.append',
        serial: 's4',
        name: 'ai',
        data: 'wants weather.',
        extras: {
          ai: {
            codec: 'ag-ui-events',
            type: 'REASONING_MESSAGE_CONTENT',
            stream: true,
            fields: { type: 'REASONING_MESSAGE_CONTENT', messageId: 'm3' },
          },
        },
      },
      {
        action: 'message.append',
        serial: 's6',
        name: 'ai',
        data: 'check.',
        extras: {
          ai: {
            codec: 'ag-ui-events',
            type: 'TEXT_MESSAGE_CONTENT',
            stream: true,
            fields: { type: 'TEXT_MESSAGE_CONTENT', messageId: 'm3' },
          },
        },
      },
      {
        action: 'message.create',
        serial: 's7',
        name: 'ai',
        data: { type: 'REASONING_MESSAGE_END', messageId: 'm3' },
        extras: { ai: { codec: 'ag-ui-events', type: 'REASONING_MESSAGE_END', ends: 's4' } },
      },
      {
        action: 'message.create',
        serial: 's8',
        name: 'ai',
        data: { type: 'REASONING_END', messageId: 'm3' },
        extras: { ai: { codec: 'ag-ui-events', type: 'REASONING_END' } },
      },
      {
        action: 'message.create',
        serial: 's9',
        name: 'ai',
        data: { type: 'TEXT_MESSAGE_END', messageId: 'm3' },
        extras: { ai: { codec: 'ag-ui-events', type: 'TEXT_MESSAGE_END', ends: 's6' } },
      },
      {
        action: 'message.create',
        serial: 's10',
        name: 'ai',
        data: { type: 'RUN_FINISHED', threadId: 'th1', runId: 'r3' },
        extras: { ai: { codec: 'ag-ui-events', type: 'RUN_FINISHED' } },
      },
    ]);

    // History stores each stream's message once, in the order the stream
    // opened, as the update its appends made of it, with its own fragments
    // joined.
    const stored = await drainHistory(pubsubClient().channels.get(name), agUiDecoder());
    expect(wireOf(stored.map((d) => d.message))).toStrictEqual([
      {
        action: 'message.create',
        serial: 's1',
        name: 'ai',
        data: { type: 'RUN_STARTED', threadId: 'th1', runId: 'r3' },
        extras: { ai: { codec: 'ag-ui-events', type: 'RUN_STARTED' } },
      },
      {
        action: 'message.create',
        serial: 's2',
        name: 'ai',
        data: { type: 'REASONING_START', messageId: 'm3' },
        extras: { ai: { codec: 'ag-ui-events', type: 'REASONING_START' } },
      },
      {
        action: 'message.create',
        serial: 's3',
        name: 'ai',
        data: { type: 'REASONING_MESSAGE_START', messageId: 'm3', role: 'reasoning' },
        extras: { ai: { codec: 'ag-ui-events', type: 'REASONING_MESSAGE_START' } },
      },
      {
        action: 'message.update',
        serial: 's4',
        name: 'ai',
        data: 'The user wants weather.',
        extras: {
          ai: {
            codec: 'ag-ui-events',
            type: 'REASONING_MESSAGE_CONTENT',
            stream: true,
            fields: { type: 'REASONING_MESSAGE_CONTENT', messageId: 'm3' },
          },
        },
      },
      {
        action: 'message.create',
        serial: 's5',
        name: 'ai',
        data: { type: 'TEXT_MESSAGE_START', messageId: 'm3' },
        extras: { ai: { codec: 'ag-ui-events', type: 'TEXT_MESSAGE_START' } },
      },
      {
        action: 'message.update',
        serial: 's6',
        name: 'ai',
        data: 'Let me check.',
        extras: {
          ai: {
            codec: 'ag-ui-events',
            type: 'TEXT_MESSAGE_CONTENT',
            stream: true,
            fields: { type: 'TEXT_MESSAGE_CONTENT', messageId: 'm3' },
          },
        },
      },
      {
        action: 'message.create',
        serial: 's7',
        name: 'ai',
        data: { type: 'REASONING_MESSAGE_END', messageId: 'm3' },
        extras: { ai: { codec: 'ag-ui-events', type: 'REASONING_MESSAGE_END', ends: 's4' } },
      },
      {
        action: 'message.create',
        serial: 's8',
        name: 'ai',
        data: { type: 'REASONING_END', messageId: 'm3' },
        extras: { ai: { codec: 'ag-ui-events', type: 'REASONING_END' } },
      },
      {
        action: 'message.create',
        serial: 's9',
        name: 'ai',
        data: { type: 'TEXT_MESSAGE_END', messageId: 'm3' },
        extras: { ai: { codec: 'ag-ui-events', type: 'TEXT_MESSAGE_END', ends: 's6' } },
      },
      {
        action: 'message.create',
        serial: 's10',
        name: 'ai',
        data: { type: 'RUN_FINISHED', threadId: 'th1', runId: 'r3' },
        extras: { ai: { codec: 'ag-ui-events', type: 'RUN_FINISHED' } },
      },
    ]);
  });

  it('reads a chunk stream from history one message per chunk, and merges it into the messages a live subscriber built', async () => {
    const name = uniqueChannelName('ag-ui');
    const clientChannel = pubsubClient().channels.get(name);
    const clientDecoder = agUiDecoder();
    const recorder = createDeliveryRecorder<AGUI.Event>();
    clientDecoder.onEvent(recorder.record);
    await clientChannel.subscribe(clientDecoder.receive);
    await adapterOn(name).pipe(streamOf(...chunkRun));
    await recorder.waitFor((d) => finished(d) === 1);

    const stored = await drainHistory(pubsubClient().channels.get(name), agUiDecoder());
    const live = await foldWithAGUIReducer(recorder.events(), history);
    const fromHistory = await foldWithAGUIReducer(
      stored.flatMap((d) => (d.event === undefined ? [] : [d.event])),
      history,
    );
    expect(fromHistory).toStrictEqual(live);
    expect(live.slice(history.length)).toStrictEqual([
      {
        id: 'm4',
        role: 'assistant',
        toolCalls: [{ id: 't2', type: 'function', function: { name: 'weather', arguments: '{"city":"Paris"}' } }],
      },
      { id: 'm5', role: 'assistant', content: 'Paris is sunny.' },
    ]);
  });

  it('pipes a run through agUiAdapter that agUiDecoder decodes and AG-UI’s reducer merges', async () => {
    const name = uniqueChannelName('ag-ui');
    const clientChannel = pubsubClient().channels.get(name);
    const decoder = agUiDecoder();
    const recorder = createDeliveryRecorder<AGUI.Event>();
    decoder.onEvent(recorder.record);
    await clientChannel.subscribe(decoder.receive);

    await agUiAdapter(pubsubClient().channels.get(name)).pipe(streamOf(...chunkRun));
    await recorder.waitFor((d) => finished(d) === 1);

    const merged = await foldWithAGUIReducer(recorder.events(), history);
    expect(merged.slice(history.length)).toStrictEqual([
      {
        id: 'm4',
        role: 'assistant',
        toolCalls: [{ id: 't2', type: 'function', function: { name: 'weather', arguments: '{"city":"Paris"}' } }],
      },
      { id: 'm5', role: 'assistant', content: 'Paris is sunny.' },
    ]);
  });

  it('does not publish a messages snapshot', async () => {
    const name = uniqueChannelName('ag-ui');
    const clientChannel = pubsubClient().channels.get(name);
    const clientDecoder = agUiDecoder();
    const recorder = createDeliveryRecorder<AGUI.Event>();
    clientDecoder.onEvent(recorder.record);
    await clientChannel.subscribe(clientDecoder.receive);

    const run = [...textRun.slice(0, -1), messagesSnapshot, ...textRun.slice(-1)];
    await adapterOn(name).pipe(streamOf(...run));
    await recorder.waitFor((d) => finished(d) === 1);

    expect(recorder.deliveries.map((d) => d.event)).toStrictEqual(decodedOf(run));
  });

  it('writes a run event by event through two writers, the second adopting the text the first stopped in', async () => {
    const name = uniqueChannelName('ag-ui');
    const clientChannel = pubsubClient().channels.get(name);
    const decoder = agUiDecoder();
    const recorder = createDeliveryRecorder<AGUI.Event>();
    decoder.onEvent(recorder.record);
    await clientChannel.subscribe(decoder.receive);

    // The first writer stops after the text's second delta of three.
    const agent = adapterOn(name);
    const first = agent.newWriter();
    for (const event of textRun.slice(0, 4)) first.write(event);
    const { handoff } = await first.close();
    const second = agent.adoptWriter(handoff);
    for (const event of textRun.slice(4)) second.write(event);
    await second.close();
    await recorder.waitFor((d) => finished(d) === 1);

    expect(recorder.events()).toStrictEqual(decodedOf(textRun));
    // The run's start carries the prompt, so the reducer shows it before the reply.
    const live = await foldWithAGUIReducer(recorder.events(), history);
    expect(live.slice(history.length)).toStrictEqual([
      prompt,
      { id: 'm1', role: 'assistant', content: 'It is 21°C in London.', metadata: { model: 'm-1' } },
    ]);

    // All three text deltas, from both writers, land on one message, so
    // history holds the text as one delta, and AG-UI's reducer merges it into
    // the message the live subscriber built.
    const contents = recorder.deliveries.filter((d) => d.event?.type === EventType.TEXT_MESSAGE_CONTENT);
    expect(new Set(contents.map((d) => d.message.serial)).size).toBe(1);
    const stored = await drainHistory(pubsubClient().channels.get(name), agUiDecoder());
    const events = stored.map((d) => d.event).filter((e) => e !== undefined);
    expect(events.filter((e) => e.type === EventType.TEXT_MESSAGE_CONTENT)).toHaveLength(1);
    expect(await foldWithAGUIReducer(events, history)).toStrictEqual(live);
  });
});
