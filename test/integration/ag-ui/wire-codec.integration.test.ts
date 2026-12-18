/**
 * The AG-UI adapter over a real Ably channel.
 *
 * An agent pipes a run, and a subscriber reads every event in order and
 * merges them with AG-UI's own reducer. These tests need the platform because
 * the argument and text streams are appends, and history returns each
 * stream's deltas as one message with the text joined, which the reducer must
 * still accept.
 */

import type * as Ably from '@ably/pubsub-core';
import type * as AGUI from '@ag-ui/core';
import { EventType } from '@ag-ui/core';
import { afterEach, describe, expect, it } from 'vitest';

import { AG_UI_MESSAGE_NAME, agUiAdapter } from '../../../src/ag-ui/index.js';
import type { AgentAdapter } from '../../../src/index.js';
import {
  at,
  chunkRun,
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
import { closeAllClients, pubsubClient } from '../../helper/pubsub-client.js';
import { streamOf } from '../../helper/test-codec.js';
import { createMessageRecorder, drainHistory, withoutStateUpdates } from '../helpers.js';

const adapterOn = (name: string): AgentAdapter<AGUI.Event> => agUiAdapter(pubsubClient().channels.get(name));

/**
 * A content event of a stream with its `delta` replaced.
 * @param event - The stream's content event.
 * @param delta - The text it carries instead.
 * @returns The event.
 */
const withDelta = (event: AGUI.Event, delta: string): AGUI.Event => {
  switch (event.type) {
    case EventType.TEXT_MESSAGE_CONTENT:
    case EventType.TOOL_CALL_ARGS:
    case EventType.REASONING_MESSAGE_CONTENT: {
      return { ...event, delta };
    }
    default: {
      throw new Error(`a ${event.type} is no stream's content`);
    }
  }
};

/**
 * The events a subscriber reads off the adapter's messages. A whole message
 * (a create, or an update from history or a late join) carries its event as
 * `data`; a patch appends to the `delta` of the event its stream opened with,
 * so it reads back as that event carrying the appended text.
 * @param messages - The messages, in channel order.
 * @returns The events.
 */
const eventsOf = (messages: Ably.InboundMessage[]): AGUI.Event[] => {
  const opened = new Map<string | undefined, AGUI.Event>();
  return withoutStateUpdates(messages)
    .filter((m) => m.name === AG_UI_MESSAGE_NAME)
    .map((m): AGUI.Event => {
      if (m.action !== 'message.patch') {
        // CAST: the AG-UI adapter publishes each event as a message's data.
        const event = m.data as AGUI.Event;
        opened.set(m.serial, event);
        return event;
      }
      const event = opened.get(m.serial);
      if (event === undefined) throw new Error(`a patch to no delta: ${String(m.serial)}`);
      return withDelta(event, (m.patches?.data ?? []).map((op) => String(op.data)).join(''));
    });
};

/** The Ably fields of one message a test asserts, with its serial labelled. */
type WireMessage =
  | { action: 'message.patch'; serial: string | undefined; name: string | undefined; patches: unknown }
  | { action: string; serial: string | undefined; name: string | undefined; data: unknown; extras: unknown };

/**
 * The Ably messages a subscriber received, as the fields a test asserts. Each
 * serial is replaced by a label in the order it first appears (`s1`, `s2`, …),
 * so the assertion states which messages share a serial without the values
 * the platform allocates. A patch shows its data operations.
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
  return messages.map((m): WireMessage => {
    const serial = m.serial === undefined ? undefined : label(m.serial);
    if (m.action === 'message.patch') return { action: m.action, serial, name: m.name, patches: m.patches?.data };
    return { action: m.action, serial, name: m.name, data: m.data as unknown, extras: m.extras as unknown };
  });
};

const finished = (messages: Ably.InboundMessage[]): number =>
  eventsOf(messages.filter((m) => m.action !== 'message.patch')).filter((e) => e.type === EventType.RUN_FINISHED)
    .length;

/** The text run as a subscriber rebuilds it live: each later delta carries the first delta's fields. */
const liveTextRun: AGUI.Event[] = [
  ...textRun.slice(0, 3),
  withDelta(at(textRun, 2), '21°C in '),
  withDelta(at(textRun, 2), 'London.'),
  ...textRun.slice(5),
];

/** The text run as history holds it: one delta carrying the joined text with the first delta's fields. */
const storedTextRun: AGUI.Event[] = [
  ...textRun.slice(0, 2),
  withDelta(at(textRun, 2), 'It is 21°C in London.'),
  ...textRun.slice(5),
];

describe('AG-UI adapter over Ably', () => {
  afterEach(() => {
    closeAllClients();
  });

  it('streams a tool-calling run, event for event, and merges it with AG-UI’s reducer', async () => {
    const name = uniqueChannelName('ag-ui');
    const agent = agUiAdapter(pubsubClient().channels.get(name), { headers: { runId: 'r2' } });
    const clientChannel = pubsubClient().channels.get(name);
    const recorder = createMessageRecorder();
    await clientChannel.subscribe(recorder.record);

    const piped = await agent.pipe(streamOf(...toolRun));
    await recorder.waitFor((d) => finished(d) === 1);

    expect(eventsOf(recorder.messages)).toStrictEqual(toolRun);
    expect(recorder.messages.at(-1)?.serial).toBe(piped.lastPublishSerial);
    // Live, the argument deltas share one message: the first creates it and
    // the second appends its fragment on the same serial. The start, the end
    // and the result are each a message of their own, and every message the
    // pipe published carries the caller's header.
    expect(wireOf(withoutStateUpdates(recorder.messages))).toStrictEqual([
      {
        action: 'message.create',
        serial: 's1',
        name: AG_UI_MESSAGE_NAME,
        data: { type: 'RUN_STARTED', threadId: 'th1', runId: 'r2' },
        extras: { headers: { runId: 'r2' } },
      },
      {
        action: 'message.create',
        serial: 's2',
        name: AG_UI_MESSAGE_NAME,
        data: { type: 'TOOL_CALL_START', toolCallId: 't1', toolCallName: 'weather', parentMessageId: 'm2' },
        extras: { headers: { runId: 'r2' } },
      },
      {
        action: 'message.create',
        serial: 's3',
        name: AG_UI_MESSAGE_NAME,
        data: { type: 'TOOL_CALL_ARGS', toolCallId: 't1', delta: '{"city":' },
        extras: { headers: { runId: 'r2' }, ai: { streamState: 'streaming' } },
      },
      {
        action: 'message.patch',
        serial: 's3',
        name: AG_UI_MESSAGE_NAME,
        patches: [{ op: 'append', path: '/delta', data: '"London"}' }],
      },
      {
        action: 'message.create',
        serial: 's4',
        name: AG_UI_MESSAGE_NAME,
        data: { type: 'TOOL_CALL_END', toolCallId: 't1' },
        extras: { headers: { runId: 'r2' } },
      },
      {
        action: 'message.create',
        serial: 's5',
        name: AG_UI_MESSAGE_NAME,
        data: { type: 'TOOL_CALL_RESULT', messageId: 'tm1', toolCallId: 't1', content: '{"temp":21}', role: 'tool' },
        extras: { headers: { runId: 'r2' } },
      },
      {
        action: 'message.create',
        serial: 's6',
        name: AG_UI_MESSAGE_NAME,
        data: { type: 'RUN_FINISHED', threadId: 'th1', runId: 'r2' },
        extras: { headers: { runId: 'r2' } },
      },
    ]);

    // History stores the argument message once, with the fragments joined,
    // as the update the appends made of it.
    const stored = await drainHistory(pubsubClient().channels.get(name));
    expect(wireOf(stored)).toStrictEqual([
      {
        action: 'message.create',
        serial: 's1',
        name: AG_UI_MESSAGE_NAME,
        data: { type: 'RUN_STARTED', threadId: 'th1', runId: 'r2' },
        extras: { headers: { runId: 'r2' } },
      },
      {
        action: 'message.create',
        serial: 's2',
        name: AG_UI_MESSAGE_NAME,
        data: { type: 'TOOL_CALL_START', toolCallId: 't1', toolCallName: 'weather', parentMessageId: 'm2' },
        extras: { headers: { runId: 'r2' } },
      },
      {
        action: 'message.update',
        serial: 's3',
        name: AG_UI_MESSAGE_NAME,
        data: { type: 'TOOL_CALL_ARGS', toolCallId: 't1', delta: '{"city":"London"}' },
        extras: { headers: { runId: 'r2' }, ai: { streamState: 'complete' } },
      },
      {
        action: 'message.create',
        serial: 's4',
        name: AG_UI_MESSAGE_NAME,
        data: { type: 'TOOL_CALL_END', toolCallId: 't1' },
        extras: { headers: { runId: 'r2' } },
      },
      {
        action: 'message.create',
        serial: 's5',
        name: AG_UI_MESSAGE_NAME,
        data: { type: 'TOOL_CALL_RESULT', messageId: 'tm1', toolCallId: 't1', content: '{"temp":21}', role: 'tool' },
        extras: { headers: { runId: 'r2' } },
      },
      {
        action: 'message.create',
        serial: 's6',
        name: AG_UI_MESSAGE_NAME,
        data: { type: 'RUN_FINISHED', threadId: 'th1', runId: 'r2' },
        extras: { headers: { runId: 'r2' } },
      },
    ]);

    const messages = await foldWithAGUIReducer(eventsOf(recorder.messages), history);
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
    const recorder = createMessageRecorder();
    await clientChannel.subscribe(recorder.record);
    await adapterOn(name).pipe(streamOf(...textRun));
    await recorder.waitFor((d) => finished(d) === 1);

    // Live, the three text deltas share one message: the first creates it
    // and the other two append their fragments on the same serial. The run's
    // start carries its input whole, the prompt on its messages included.
    expect(wireOf(withoutStateUpdates(recorder.messages))).toStrictEqual([
      {
        action: 'message.create',
        serial: 's1',
        name: AG_UI_MESSAGE_NAME,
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
        extras: undefined,
      },
      {
        action: 'message.create',
        serial: 's2',
        name: AG_UI_MESSAGE_NAME,
        data: { type: 'TEXT_MESSAGE_START', messageId: 'm1', role: 'assistant' },
        extras: undefined,
      },
      {
        action: 'message.create',
        serial: 's3',
        name: AG_UI_MESSAGE_NAME,
        data: { type: 'TEXT_MESSAGE_CONTENT', messageId: 'm1', delta: 'It is ', timestamp: 1 },
        extras: { ai: { streamState: 'streaming' } },
      },
      {
        action: 'message.patch',
        serial: 's3',
        name: AG_UI_MESSAGE_NAME,
        patches: [{ op: 'append', path: '/delta', data: '21°C in ' }],
      },
      {
        action: 'message.patch',
        serial: 's3',
        name: AG_UI_MESSAGE_NAME,
        patches: [{ op: 'append', path: '/delta', data: 'London.' }],
      },
      {
        action: 'message.create',
        serial: 's4',
        name: AG_UI_MESSAGE_NAME,
        data: { type: 'TEXT_MESSAGE_END', messageId: 'm1', metadata: { model: 'm-1' } },
        extras: undefined,
      },
      {
        action: 'message.create',
        serial: 's5',
        name: AG_UI_MESSAGE_NAME,
        data: { type: 'RUN_FINISHED', threadId: 'th1', runId: 'r1' },
        extras: undefined,
      },
    ]);
    expect(eventsOf(recorder.messages)).toStrictEqual(liveTextRun);

    // History stores the text message once, as the update the appends made of
    // it: the first delta with the three fragments joined.
    const stored = await drainHistory(pubsubClient().channels.get(name));
    expect(wireOf(stored)).toStrictEqual([
      {
        action: 'message.create',
        serial: 's1',
        name: AG_UI_MESSAGE_NAME,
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
        extras: undefined,
      },
      {
        action: 'message.create',
        serial: 's2',
        name: AG_UI_MESSAGE_NAME,
        data: { type: 'TEXT_MESSAGE_START', messageId: 'm1', role: 'assistant' },
        extras: undefined,
      },
      {
        action: 'message.update',
        serial: 's3',
        name: AG_UI_MESSAGE_NAME,
        data: { type: 'TEXT_MESSAGE_CONTENT', messageId: 'm1', delta: 'It is 21°C in London.', timestamp: 1 },
        extras: { ai: { streamState: 'complete' } },
      },
      {
        action: 'message.create',
        serial: 's4',
        name: AG_UI_MESSAGE_NAME,
        data: { type: 'TEXT_MESSAGE_END', messageId: 'm1', metadata: { model: 'm-1' } },
        extras: undefined,
      },
      {
        action: 'message.create',
        serial: 's5',
        name: AG_UI_MESSAGE_NAME,
        data: { type: 'RUN_FINISHED', threadId: 'th1', runId: 'r1' },
        extras: undefined,
      },
    ]);
    expect(eventsOf(stored)).toStrictEqual(storedTextRun);

    const live = await foldWithAGUIReducer(eventsOf(recorder.messages), history);
    const fromHistory = await foldWithAGUIReducer(eventsOf(stored), history);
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
    const recorder = createMessageRecorder();
    await clientChannel.subscribe(recorder.record);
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
    expect(eventsOf(recorder.messages)[0]).toStrictEqual(started);
    const stored = await drainHistory(pubsubClient().channels.get(name));
    expect(eventsOf(stored)[0]).toStrictEqual(started);

    // A client that holds the conversation before the prompt shows the prompt.
    const reply = { id: 'm1', role: 'assistant', content: 'It is 21°C in London.', metadata: { model: 'm-1' } };
    const fromHistory = eventsOf(stored);
    expect(await foldWithAGUIReducer(eventsOf(recorder.messages), history)).toStrictEqual([...history, prompt, reply]);
    expect(await foldWithAGUIReducer(fromHistory, history)).toStrictEqual([...history, prompt, reply]);
    // The client that sent the prompt holds it already. AG-UI's reducer adds a
    // message from a run's input only when the client holds none with that
    // id, so that client shows the prompt once.
    expect(await foldWithAGUIReducer(eventsOf(recorder.messages), [...history, prompt])).toStrictEqual([
      ...history,
      prompt,
      reply,
    ]);
  });

  it('carries each event’s rawEvent, live and from history, and the first delta’s on the deltas’ message', async () => {
    const name = uniqueChannelName('ag-ui');
    const clientChannel = pubsubClient().channels.get(name);
    const recorder = createMessageRecorder();
    await clientChannel.subscribe(recorder.record);
    const run = withRawEvents(textRun);
    await adapterOn(name).pipe(streamOf(...run));
    await recorder.waitFor((d) => finished(d) === 1);

    // Every event published whole arrives with its rawEvent. A later delta
    // patches only the text, so it reads back with the first delta's.
    expect(eventsOf(recorder.messages)).toStrictEqual([
      ...run.slice(0, 3),
      withDelta(at(run, 2), '21°C in '),
      withDelta(at(run, 2), 'London.'),
      ...run.slice(5),
    ]);
    expect(eventsOf(await drainHistory(pubsubClient().channels.get(name)))).toStrictEqual([
      ...run.slice(0, 2),
      withDelta(at(run, 2), 'It is 21°C in London.'),
      ...run.slice(5),
    ]);
  });

  it('streams a reasoning message and a text message under one id as two appended messages, live and from history', async () => {
    const name = uniqueChannelName('ag-ui');
    const clientChannel = pubsubClient().channels.get(name);
    const recorder = createMessageRecorder();
    await clientChannel.subscribe(recorder.record);
    await adapterOn(name).pipe(streamOf(...reasoningRun));
    await recorder.waitFor((d) => finished(d) === 1);

    expect(eventsOf(recorder.messages)).toStrictEqual(reasoningRun);

    // Live, the reasoning deltas and the text deltas interleave, and each
    // stream appends to its own message: the prefixes in the stream keys keep
    // one messageId's two streams on two serials.
    expect(wireOf(withoutStateUpdates(recorder.messages))).toStrictEqual([
      {
        action: 'message.create',
        serial: 's1',
        name: AG_UI_MESSAGE_NAME,
        data: { type: 'RUN_STARTED', threadId: 'th1', runId: 'r3' },
        extras: undefined,
      },
      {
        action: 'message.create',
        serial: 's2',
        name: AG_UI_MESSAGE_NAME,
        data: { type: 'REASONING_START', messageId: 'm3' },
        extras: undefined,
      },
      {
        action: 'message.create',
        serial: 's3',
        name: AG_UI_MESSAGE_NAME,
        data: { type: 'REASONING_MESSAGE_START', messageId: 'm3', role: 'reasoning' },
        extras: undefined,
      },
      {
        action: 'message.create',
        serial: 's4',
        name: AG_UI_MESSAGE_NAME,
        data: { type: 'REASONING_MESSAGE_CONTENT', messageId: 'm3', delta: 'The user ' },
        extras: { ai: { streamState: 'streaming' } },
      },
      {
        action: 'message.create',
        serial: 's5',
        name: AG_UI_MESSAGE_NAME,
        data: { type: 'TEXT_MESSAGE_START', messageId: 'm3' },
        extras: undefined,
      },
      {
        action: 'message.create',
        serial: 's6',
        name: AG_UI_MESSAGE_NAME,
        data: { type: 'TEXT_MESSAGE_CONTENT', messageId: 'm3', delta: 'Let me ' },
        extras: { ai: { streamState: 'streaming' } },
      },
      {
        action: 'message.patch',
        serial: 's4',
        name: AG_UI_MESSAGE_NAME,
        patches: [{ op: 'append', path: '/delta', data: 'wants weather.' }],
      },
      {
        action: 'message.patch',
        serial: 's6',
        name: AG_UI_MESSAGE_NAME,
        patches: [{ op: 'append', path: '/delta', data: 'check.' }],
      },
      {
        action: 'message.create',
        serial: 's7',
        name: AG_UI_MESSAGE_NAME,
        data: { type: 'REASONING_MESSAGE_END', messageId: 'm3' },
        extras: undefined,
      },
      {
        action: 'message.create',
        serial: 's8',
        name: AG_UI_MESSAGE_NAME,
        data: { type: 'REASONING_END', messageId: 'm3' },
        extras: undefined,
      },
      {
        action: 'message.create',
        serial: 's9',
        name: AG_UI_MESSAGE_NAME,
        data: { type: 'TEXT_MESSAGE_END', messageId: 'm3' },
        extras: undefined,
      },
      {
        action: 'message.create',
        serial: 's10',
        name: AG_UI_MESSAGE_NAME,
        data: { type: 'RUN_FINISHED', threadId: 'th1', runId: 'r3' },
        extras: undefined,
      },
    ]);

    // History stores each stream's message once, in the order the stream
    // opened, as the update its appends made of it, with its own fragments
    // joined.
    const stored = await drainHistory(pubsubClient().channels.get(name));
    expect(wireOf(stored)).toStrictEqual([
      {
        action: 'message.create',
        serial: 's1',
        name: AG_UI_MESSAGE_NAME,
        data: { type: 'RUN_STARTED', threadId: 'th1', runId: 'r3' },
        extras: undefined,
      },
      {
        action: 'message.create',
        serial: 's2',
        name: AG_UI_MESSAGE_NAME,
        data: { type: 'REASONING_START', messageId: 'm3' },
        extras: undefined,
      },
      {
        action: 'message.create',
        serial: 's3',
        name: AG_UI_MESSAGE_NAME,
        data: { type: 'REASONING_MESSAGE_START', messageId: 'm3', role: 'reasoning' },
        extras: undefined,
      },
      {
        action: 'message.update',
        serial: 's4',
        name: AG_UI_MESSAGE_NAME,
        data: { type: 'REASONING_MESSAGE_CONTENT', messageId: 'm3', delta: 'The user wants weather.' },
        extras: { ai: { streamState: 'complete' } },
      },
      {
        action: 'message.create',
        serial: 's5',
        name: AG_UI_MESSAGE_NAME,
        data: { type: 'TEXT_MESSAGE_START', messageId: 'm3' },
        extras: undefined,
      },
      {
        action: 'message.update',
        serial: 's6',
        name: AG_UI_MESSAGE_NAME,
        data: { type: 'TEXT_MESSAGE_CONTENT', messageId: 'm3', delta: 'Let me check.' },
        extras: { ai: { streamState: 'complete' } },
      },
      {
        action: 'message.create',
        serial: 's7',
        name: AG_UI_MESSAGE_NAME,
        data: { type: 'REASONING_MESSAGE_END', messageId: 'm3' },
        extras: undefined,
      },
      {
        action: 'message.create',
        serial: 's8',
        name: AG_UI_MESSAGE_NAME,
        data: { type: 'REASONING_END', messageId: 'm3' },
        extras: undefined,
      },
      {
        action: 'message.create',
        serial: 's9',
        name: AG_UI_MESSAGE_NAME,
        data: { type: 'TEXT_MESSAGE_END', messageId: 'm3' },
        extras: undefined,
      },
      {
        action: 'message.create',
        serial: 's10',
        name: AG_UI_MESSAGE_NAME,
        data: { type: 'RUN_FINISHED', threadId: 'th1', runId: 'r3' },
        extras: undefined,
      },
    ]);
  });

  it('reads a chunk stream from history one message per chunk, and merges it into the messages a live subscriber built', async () => {
    const name = uniqueChannelName('ag-ui');
    const clientChannel = pubsubClient().channels.get(name);
    const recorder = createMessageRecorder();
    await clientChannel.subscribe(recorder.record);
    await adapterOn(name).pipe(streamOf(...chunkRun));
    await recorder.waitFor((d) => finished(d) === 1);

    const stored = await drainHistory(pubsubClient().channels.get(name));
    expect(stored.map((m) => m.action)).toStrictEqual(chunkRun.map(() => 'message.create'));
    const live = await foldWithAGUIReducer(eventsOf(recorder.messages), history);
    const fromHistory = await foldWithAGUIReducer(eventsOf(stored), history);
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

  it('pipes a run through agUiAdapter that a subscriber rebuilds and AG-UI’s reducer merges', async () => {
    const name = uniqueChannelName('ag-ui');
    const clientChannel = pubsubClient().channels.get(name);
    const recorder = createMessageRecorder();
    await clientChannel.subscribe(recorder.record);

    await agUiAdapter(pubsubClient().channels.get(name)).pipe(streamOf(...chunkRun));
    await recorder.waitFor((d) => finished(d) === 1);

    const merged = await foldWithAGUIReducer(eventsOf(recorder.messages), history);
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
    const recorder = createMessageRecorder();
    await clientChannel.subscribe(recorder.record);

    const run = [...textRun.slice(0, -1), messagesSnapshot, ...textRun.slice(-1)];
    await adapterOn(name).pipe(streamOf(...run));
    await recorder.waitFor((d) => finished(d) === 1);

    expect(eventsOf(recorder.messages)).toStrictEqual(liveTextRun);
    expect(eventsOf(recorder.messages).some((e) => e.type === EventType.MESSAGES_SNAPSHOT)).toBe(false);
  });

  it('writes a run event by event through two writers, the second adopting the text the first stopped in', async () => {
    const name = uniqueChannelName('ag-ui');
    const clientChannel = pubsubClient().channels.get(name);
    const recorder = createMessageRecorder();
    await clientChannel.subscribe(recorder.record);

    // The first writer stops after the text's second delta of three.
    const agentChannel = pubsubClient().channels.get(name);
    const adapter = agUiAdapter(agentChannel);
    const first = adapter.newWriter();
    for (const event of textRun.slice(0, 4)) first.write(event);
    const { handoff } = await first.close();
    const second = adapter.adoptWriter(handoff);
    for (const event of textRun.slice(4)) second.write(event);
    await second.close();
    await recorder.waitFor((d) => finished(d) === 1);

    expect(eventsOf(recorder.messages)).toStrictEqual(liveTextRun);
    // The run's start carries the prompt, so the reducer shows it before the reply.
    const live = await foldWithAGUIReducer(eventsOf(recorder.messages), history);
    expect(live.slice(history.length)).toStrictEqual([
      prompt,
      { id: 'm1', role: 'assistant', content: 'It is 21°C in London.', metadata: { model: 'm-1' } },
    ]);

    // All three text deltas, from both adapters, land on one message, which
    // the second adapter sets complete, so history holds the text as one
    // delta, and AG-UI's reducer merges it into the message the live
    // subscriber built.
    const opened = recorder.messages[2];
    expect(recorder.messages.filter((m) => m.serial === opened?.serial).map((m) => m.action)).toStrictEqual([
      'message.create',
      'message.patch',
      'message.patch',
      'message.update',
    ]);
    const stored = eventsOf(await drainHistory(pubsubClient().channels.get(name)));
    expect(stored).toStrictEqual(storedTextRun);
    expect(await foldWithAGUIReducer(stored, history)).toStrictEqual(live);
  });
});
