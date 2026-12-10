/**
 * The Vercel adapter over a real Ably channel.
 *
 * An agent pipes the chunk stream `toUIMessageStream` gives it, a client
 * publishes a `user-message`, and a plain Pub/Sub subscriber rebuilds the
 * chunks and folds them with the AI SDK's own reducer. The platform is what
 * makes these worth running: the text and tool-input streams are patches to
 * one message, history returns each stream's message whole with the text
 * joined, and the ephemeral flag on a transient data part is echoed on
 * delivery.
 *
 * The relay adapter for Temporal's AI SDK plugin is given its events as the
 * relay hands them over: the workflow's own chunks as objects, and the
 * model's stream parts as the plugin publishes them, JSON encoded to bytes.
 * A reply's text, cut by a checkpoint, is appended to one message across two
 * activity attempts.
 */

import type * as Ably from '@ably/pubsub-core';
import type * as AI from 'ai';
import { afterEach, describe, expect, it } from 'vitest';

import type { AgentAdapter, RelayJsonValue } from '../../../src/index.js';
import {
  VERCEL_MESSAGE_NAME,
  vercelAdapter,
  type VercelEvent,
  vercelTemporalRelayAdapter,
} from '../../../src/vercel/index.js';
import { uniqueChannelName } from '../../helper/identifier.js';
import { closeAllClients, pubsubClient } from '../../helper/pubsub-client.js';
import { streamOf } from '../../helper/test-events.js';
import { foldWithProviderReducer } from '../../helper/ui-message-fold.js';
import { createMessageRecorder, drainHistory } from '../helpers.js';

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
  return messages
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

const textOf = (message: AI.UIMessage | undefined): string | undefined =>
  message?.parts.find((p): p is AI.TextUIPart => p.type === 'text')?.text;

describe('Vercel adapter over Ably', () => {
  afterEach(() => {
    closeAllClients();
  });

  it('pipes a turn through vercelAdapter that a subscriber rebuilds chunk for chunk and the AI SDK’s reducer folds', async () => {
    const name = uniqueChannelName('vercel');
    const recorder = createMessageRecorder();
    await pubsubClient().channels.get(name).subscribe(recorder.record);

    const result = await vercelAdapter(pubsubClient().channels.get(name)).pipe(streamOf(...turn));
    await recorder.waitFor(isFinish);

    // The finish chunk is the last publish, so its serial is the pipe's.
    expect(result.lastPublishSerial).toBe(recorder.messages.at(-1)?.serial);
    const chunks = chunksOf(recorder.messages);
    expect(chunks).toStrictEqual(rebuiltTurn);

    const message = await foldWithProviderReducer(chunks.filter(isChunk));
    expect(textOf(message)).toBe('It is 21°C in London.');
    const toolPart = message?.parts.find((p) => p.type === 'tool-weather');
    expect(toolPart).toMatchObject({ state: 'output-available', input: { city: 'London' }, output: { temp: 21 } });
  });

  it('carries each chunk whole as a message’s data, and a stream’s later deltas as patches to its first', async () => {
    const name = uniqueChannelName('vercel');
    const recorder = createMessageRecorder();
    await pubsubClient().channels.get(name).subscribe(recorder.record);

    await adapterOn(name).pipe(streamOf(...turn));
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

  it('publishes a user message a subscriber reads whole, under the serial write returns', async () => {
    const name = uniqueChannelName('vercel');
    const recorder = createMessageRecorder();
    await pubsubClient().channels.get(name).subscribe(recorder.record);

    const message: AI.UIMessage = { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'What is the weather?' }] };
    const serial = await adapterOn(name).write({ type: 'user-message', message });
    await recorder.waitFor((messages) => messages.length === 1);

    expect(chunksOf(recorder.messages)).toStrictEqual([{ type: 'user-message', message }]);
    expect(recorder.messages[0]?.serial).toBe(serial);
  });

  it('reads a finished turn from history as the chunks the agent produced, with each stream’s deltas joined', async () => {
    const name = uniqueChannelName('vercel');
    await adapterOn(name).pipe(streamOf(...turn));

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
    expect(textOf(await foldWithProviderReducer(history.filter(isChunk)))).toBe('It is 21°C in London.');
  });

  it('delivers a transient data part live, flagged ephemeral on the wire', async () => {
    const name = uniqueChannelName('vercel');
    const recorder = createMessageRecorder();
    await pubsubClient().channels.get(name).subscribe(recorder.record);

    await adapterOn(name).pipe(
      streamOf<VercelEvent>(
        { type: 'data-progress', data: { percent: 50 }, transient: true },
        { type: 'data-result', id: 'r1', data: { answer: 42 } },
      ),
    );
    await recorder.waitFor((messages) => messages.length === 2);

    expect(chunksOf(recorder.messages)).toStrictEqual([
      { type: 'data-progress', data: { percent: 50 }, transient: true },
      { type: 'data-result', id: 'r1', data: { answer: 42 } },
    ]);
    expect(recorder.messages[0]?.extras).toMatchObject({ ephemeral: true });
    expect(recorder.messages[1]?.extras ?? {}).not.toHaveProperty('ephemeral');
  });

  it('writes a turn chunk by chunk through two adapters, the second adopting the text the first stopped in', async () => {
    const name = uniqueChannelName('vercel');
    const recorder = createMessageRecorder();
    await pubsubClient().channels.get(name).subscribe(recorder.record);

    // The first adapter stops after the text's first delta.
    const agentChannel = pubsubClient().channels.get(name);
    const first = vercelAdapter(agentChannel);
    for (const chunk of turn.slice(0, 9)) await first.write(chunk);
    const { handoff } = await first.close();
    const second = vercelAdapter(agentChannel, { handoff });
    for (const chunk of turn.slice(9)) await second.write(chunk);
    await second.close();
    await recorder.waitFor(isFinish);

    const live = chunksOf(recorder.messages);
    expect(live).toStrictEqual(rebuiltTurn);
    expect(textOf(await foldWithProviderReducer(live.filter(isChunk)))).toBe('It is 21°C in London.');

    // The second adapter's delta patches the message the first adapter's
    // opened, so history holds the text as one delta, and the AI SDK's
    // reducer folds it into the same text.
    const opened = recorder.messages.find((m) => typeOf(m) === 'text-delta');
    const patch = recorder.messages.find((m) => m.action === 'message.patch' && m.serial === opened?.serial);
    expect(patch?.patches?.data).toEqual([{ op: 'append', path: '/delta', data: ' in London.' }]);
    const history = chunksOf(await drainHistory(pubsubClient().channels.get(name))).filter(isChunk);
    expect(history.filter((c) => c.type === 'text-delta')).toHaveLength(1);
    expect(textOf(await foldWithProviderReducer(history))).toBe('It is 21°C in London.');
  });
});

const encoder = new TextEncoder();

/** A turn's Workflow Stream: the workflow's chunks as objects, and one model call's parts as bytes. */
const workflowStream: (VercelEvent | Uint8Array)[] = [
  { type: 'start', messageId: 'msg_1' },
  ...[
    { type: 'stream-start', warnings: [] },
    { type: 'response-metadata', id: 'r1', modelId: 'm' },
    { type: 'text-start', id: 'txt_1' },
    { type: 'text-delta', id: 'txt_1', delta: 'It is 21°C' },
    { type: 'text-delta', id: 'txt_1', delta: ' in London.' },
    { type: 'text-end', id: 'txt_1' },
    {
      type: 'finish',
      usage: {
        inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 1, text: 1, reasoning: 0 },
      },
      finishReason: { unified: 'stop', raw: 'stop' },
    },
  ].map((part) => encoder.encode(JSON.stringify(part))),
  { type: 'finish', finishReason: 'stop' },
];

/** The chunks `toUIMessageStream` gives for the same turn. */
const relayedReply: VercelEvent[] = [
  { type: 'start', messageId: 'msg_1' },
  { type: 'start-step' },
  { type: 'text-start', id: 'txt_1' },
  { type: 'text-delta', id: 'txt_1', delta: 'It is 21°C' },
  { type: 'text-delta', id: 'txt_1', delta: ' in London.' },
  { type: 'text-end', id: 'txt_1' },
  { type: 'finish-step' },
  { type: 'finish', finishReason: 'stop' },
];

describe("Vercel relay adapter for Temporal's AI SDK plugin over Ably", () => {
  afterEach(() => {
    closeAllClients();
  });

  it('relays a turn of model parts and workflow chunks across a checkpoint that cuts its text, on one message', async () => {
    const name = uniqueChannelName('vercel');
    const recorder = createMessageRecorder();
    await pubsubClient().channels.get(name).subscribe(recorder.record);

    // Each relay activity attempt gets its own adapter from the factory. The
    // first checkpoints after the text's first delta and then fails, so the
    // relay aborts it, and the handoff it stored in workflow history comes
    // back to the next attempt as JSON.
    const factory = vercelTemporalRelayAdapter();
    const agentChannel = pubsubClient().channels.get(name);
    // eslint-disable-next-line unicorn/no-null -- the relay passes null when a route starts
    const first = factory(agentChannel, null);
    for (const [offset, data] of workflowStream.slice(0, 5).entries()) first.write({ topic: 'turn', offset, data });
    const checkpoint = await first.flush();
    first.abort();
    // eslint-disable-next-line unicorn/prefer-structured-clone -- workflow history stores JSON, which structuredClone does not model
    const stored: unknown = JSON.parse(JSON.stringify(checkpoint.handoff));
    // CAST: what the relay reads back from history is the JSON it stored.
    const second = factory(agentChannel, stored as RelayJsonValue);
    for (const [offset, data] of workflowStream.slice(5).entries())
      second.write({ topic: 'turn', offset: 5 + offset, data });
    await second.close();
    await recorder.waitFor(isFinish);

    const chunks = chunksOf(recorder.messages);
    expect(chunks).toStrictEqual(relayedReply);
    const opened = recorder.messages.find((m) => typeOf(m) === 'text-delta');
    const patches = recorder.messages.filter((m) => m.action === 'message.patch');
    expect(patches.map((m) => [m.serial, m.patches?.data])).toEqual([
      [opened?.serial, [{ op: 'append', path: '/delta', data: ' in London.' }]],
    ]);
    expect(textOf(await foldWithProviderReducer(chunks.filter(isChunk)))).toBe('It is 21°C in London.');
  });
});
