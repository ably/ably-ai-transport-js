/**
 * The Vercel adapter over a real Ably channel.
 *
 * An agent pipes the chunk stream `toUIMessageStream` gives it, a client
 * publishes a `user-message`, and a subscriber folds the chunks it reads with the
 * AI SDK's own reducer. The platform is what makes these worth running: the
 * text and tool-input streams are appends, history returns each stream's
 * deltas as one message with the text joined, and the ephemeral flag on a
 * transient data part is echoed on delivery.
 */

import type * as Ably from '@ably/pubsub-core';
import type * as AI from 'ai';
import { afterEach, describe, expect, it } from 'vitest';

import type { AgentAdapter } from '../../../src/index.js';
import { VERCEL_MESSAGE_NAME, vercelAdapter, type VercelEvent } from '../../../src/vercel/index.js';
import { uniqueChannelName } from '../../helper/identifier.js';
import { closeAllClients, pubsubClient } from '../../helper/pubsub-client.js';
import { streamOf } from '../../helper/test-events.js';
import { foldWithProviderReducer } from '../../helper/ui-message-fold.js';
import { createMessageRecorder, drainHistory, withoutStateUpdates } from '../helpers.js';

const adapterOn = (name: string): AgentAdapter<VercelEvent> => vercelAdapter(pubsubClient().channels.get(name));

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
  { type: 'text-delta', id: 'txt_1', delta: 'It is 21°C', providerMetadata: { openai: { itemId: 'msg_1' } } },
  { type: 'text-delta', id: 'txt_1', delta: ' in London.' },
  { type: 'text-end', id: 'txt_1' },
  { type: 'finish-step' },
  { type: 'finish', finishReason: 'stop' },
];

/**
 * The turn as a subscriber rebuilds it: a patch is a delta with the opening
 * delta's other fields, so the text's second delta carries the first one's
 * provider metadata.
 */
const rebuiltTurn: VercelEvent[] = [
  ...turn.slice(0, 9),
  { type: 'text-delta', id: 'txt_1', delta: ' in London.', providerMetadata: { openai: { itemId: 'msg_1' } } },
  ...turn.slice(10),
];

/**
 * The chunks a subscriber reads off the adapter's messages. A whole message
 * (a create, or an update from history or a late join) carries its chunk as
 * `data`; a patch appends to the delta its stream opened with, so it reads
 * back as that delta carrying the appended text.
 * @param messages - The messages, in channel order.
 * @returns The chunks.
 */
const chunksOf = (messages: Ably.InboundMessage[]): VercelEvent[] => {
  const opened = new Map<string | undefined, VercelEvent>();
  return withoutStateUpdates(messages)
    .filter((m) => m.name === VERCEL_MESSAGE_NAME)
    .map((m): VercelEvent => {
      if (m.action !== 'message.patch') {
        // CAST: the Vercel adapter publishes each chunk as a message's data.
        const chunk = m.data as VercelEvent;
        opened.set(m.serial, chunk);
        return chunk;
      }
      const text = (m.patches?.data ?? []).map((op) => String(op.data)).join('');
      const delta = opened.get(m.serial);
      if (delta?.type === 'tool-input-delta') return { ...delta, inputTextDelta: text };
      if (delta?.type === 'text-delta' || delta?.type === 'reasoning-delta') return { ...delta, delta: text };
      throw new Error(`a patch to a message that opened no delta: ${String(m.serial)}`);
    });
};

const isChunk = (e: VercelEvent): e is AI.UIMessageChunk => e.type !== 'user-message';

// CAST: the chunk a message carries, read only for its type.
const typeOf = (m: Ably.InboundMessage): string | undefined => (m.data as { type?: string } | undefined)?.type;

const isFinish = (messages: Ably.InboundMessage[]): boolean => messages.some((m) => typeOf(m) === 'finish');

describe('Vercel adapter over Ably', () => {
  afterEach(() => {
    closeAllClients();
  });

  it('pipes a turn through vercelAdapter that a subscriber rebuilds chunk for chunk and the AI SDK’s reducer folds', async () => {
    const name = uniqueChannelName('vercel');
    const clientChannel = pubsubClient().channels.get(name);
    const recorder = createMessageRecorder();
    await clientChannel.subscribe(recorder.record);

    const result = await vercelAdapter(pubsubClient().channels.get(name)).pipe(streamOf(...turn));
    await recorder.waitFor(isFinish);

    // The finish chunk is the last publish, so its serial is the pipe's.
    expect(result.lastPublishSerial).toBe(recorder.messages.at(-1)?.serial);
    const chunks = chunksOf(recorder.messages);
    expect(chunks).toStrictEqual(rebuiltTurn);

    const message = await foldWithProviderReducer(chunks.filter(isChunk));
    const textPart = message?.parts.find((p): p is AI.TextUIPart => p.type === 'text');
    expect(textPart?.text).toBe('It is 21°C in London.');
    const toolPart = message?.parts.find((p) => p.type === 'tool-weather');
    expect(toolPart).toMatchObject({ state: 'output-available', input: { city: 'London' }, output: { temp: 21 } });
  });

  it('carries each chunk whole as a message’s data, and a stream’s later deltas as patches to its first', async () => {
    const name = uniqueChannelName('vercel');
    const agent = adapterOn(name);
    const clientChannel = pubsubClient().channels.get(name);
    const recorder = createMessageRecorder();
    await clientChannel.subscribe(recorder.record);

    await agent.pipe(streamOf(...turn));
    await recorder.waitFor(isFinish);

    // Nothing but the chunk: no extras on a message with no headers, a
    // nested value such as the provider metadata as it was.
    const available = recorder.messages.find((m) => typeOf(m) === 'tool-input-available');
    expect(available?.name).toBe(VERCEL_MESSAGE_NAME);
    expect(available?.data).toStrictEqual(turn[5]);
    expect(available?.extras).toBeUndefined();
    const opened = recorder.messages.find((m) => typeOf(m) === 'text-delta');
    expect(opened?.data).toStrictEqual(turn[8]);
    const patches = recorder.messages.filter((m) => m.action === 'message.patch');
    expect(patches.map((m) => [m.serial, m.patches?.data])).toEqual([
      [
        recorder.messages.find((m) => typeOf(m) === 'tool-input-delta')?.serial,
        [{ op: 'append', path: '/inputTextDelta', data: '"London"}' }],
      ],
      [opened?.serial, [{ op: 'append', path: '/delta', data: ' in London.' }]],
    ]);
  });

  it('publishes a user message a subscriber reads whole, under the serial send returns', async () => {
    const name = uniqueChannelName('vercel');
    const client = adapterOn(name);
    const agentChannel = pubsubClient().channels.get(name);
    const recorder = createMessageRecorder();
    await agentChannel.subscribe(recorder.record);

    const message: AI.UIMessage = { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'What is the weather?' }] };
    const { serial } = await client.send({ type: 'user-message', message });
    await recorder.waitFor((d) => d.length === 1);

    expect(chunksOf(recorder.messages)).toStrictEqual([{ type: 'user-message', message }]);
    expect(recorder.messages[0]?.serial).toBe(serial);
  });

  it('reads a finished turn from history as the chunks the agent produced, with each stream’s deltas joined', async () => {
    const name = uniqueChannelName('vercel');
    const agent = adapterOn(name);
    await agent.pipe(streamOf(...turn));

    const history = chunksOf(await drainHistory(pubsubClient().channels.get(name)));

    // Every chunk reads back as itself except a stream's deltas, which share
    // one message and come back as one delta carrying the joined text. The
    // AI SDK's reducer folds this sequence as it folds the live one.
    expect(history).toStrictEqual([
      { type: 'start', messageId: 'msg_1' },
      { type: 'start-step' },
      { type: 'tool-input-start', toolCallId: 'call_1', toolName: 'weather' },
      { type: 'tool-input-delta', toolCallId: 'call_1', inputTextDelta: '{"city":"London"}' },
      { type: 'tool-input-available', toolCallId: 'call_1', toolName: 'weather', input: { city: 'London' } },
      { type: 'tool-output-available', toolCallId: 'call_1', output: { temp: 21 } },
      { type: 'text-start', id: 'txt_1' },
      {
        type: 'text-delta',
        id: 'txt_1',
        delta: 'It is 21°C in London.',
        providerMetadata: { openai: { itemId: 'msg_1' } },
      },
      { type: 'text-end', id: 'txt_1' },
      { type: 'finish-step' },
      { type: 'finish', finishReason: 'stop' },
    ]);
    const message = await foldWithProviderReducer(history.filter(isChunk));
    const textPart = message?.parts.find((p): p is AI.TextUIPart => p.type === 'text');
    expect(textPart?.text).toBe('It is 21°C in London.');
  });

  it('delivers a transient data part live, flagged ephemeral on the wire', async () => {
    const name = uniqueChannelName('vercel');
    const agent = adapterOn(name);
    const clientChannel = pubsubClient().channels.get(name);
    const recorder = createMessageRecorder();
    await clientChannel.subscribe(recorder.record);

    await agent.pipe(
      streamOf<VercelEvent>(
        { type: 'data-progress', data: { percent: 50 }, transient: true },
        { type: 'data-result', id: 'r1', data: { answer: 42 } },
      ),
    );
    await recorder.waitFor((d) => d.length === 2);
    expect(chunksOf(recorder.messages)).toStrictEqual([
      { type: 'data-progress', data: { percent: 50 }, transient: true },
      { type: 'data-result', id: 'r1', data: { answer: 42 } },
    ]);
    expect(recorder.messages[0]?.extras).toMatchObject({ ephemeral: true });
    expect(recorder.messages[1]?.extras ?? {}).not.toHaveProperty('ephemeral');
  });

  it('writes a turn chunk by chunk through two writers, the second adopting the text the first stopped in', async () => {
    const name = uniqueChannelName('vercel');
    const clientChannel = pubsubClient().channels.get(name);
    const recorder = createMessageRecorder();
    await clientChannel.subscribe(recorder.record);

    // The first writer stops after the text's first delta.
    const agentChannel = pubsubClient().channels.get(name);
    const adapter = vercelAdapter(agentChannel);
    const first = adapter.newWriter();
    for (const chunk of turn.slice(0, 9)) first.write(chunk);
    const { handoff } = await first.close();
    const second = adapter.adoptWriter(handoff);
    for (const chunk of turn.slice(9)) second.write(chunk);
    await second.close();
    await recorder.waitFor(isFinish);

    expect(chunksOf(recorder.messages)).toStrictEqual(rebuiltTurn);
    const live = await foldWithProviderReducer(chunksOf(recorder.messages).filter(isChunk));
    expect(live?.parts.find((p): p is AI.TextUIPart => p.type === 'text')?.text).toBe('It is 21°C in London.');

    // Both adapters' text deltas land on one message, so history holds the
    // text as one delta, and the AI SDK's reducer folds it into the same text.
    const opened = recorder.messages.find((m) => typeOf(m) === 'text-delta');
    const patch = recorder.messages.find((m) => m.action === 'message.patch' && m.serial === opened?.serial);
    expect(patch?.patches?.data).toEqual([{ op: 'append', path: '/delta', data: ' in London.' }]);
    const history = await drainHistory(pubsubClient().channels.get(name));
    const chunks = chunksOf(history).filter(isChunk);
    expect(chunks.filter((c) => c.type === 'text-delta')).toHaveLength(1);
    const stored = await foldWithProviderReducer(chunks);
    expect(stored?.parts.find((p): p is AI.TextUIPart => p.type === 'text')?.text).toBe('It is 21°C in London.');
  });
});
