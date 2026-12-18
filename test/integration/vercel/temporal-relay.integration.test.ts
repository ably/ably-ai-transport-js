/**
 * The relay adapter for Temporal's AI SDK plugin over a real Ably channel.
 *
 * The relay's events are written as the relay would hand them over: the
 * workflow's own chunks as objects, and the model's stream parts as the
 * plugin publishes them, JSON encoded to bytes. The platform is what makes
 * this worth running: a reply's text, cut by a checkpoint, is appended to one
 * message across two activity attempts.
 */

import type * as Ably from '@ably/pubsub-core';
import type * as AI from 'ai';
import { afterEach, describe, expect, it } from 'vitest';

import type { RelayJsonValue } from '../../../src/index.js';
import { VERCEL_MESSAGE_NAME, type VercelEvent, vercelTemporalRelayAdapter } from '../../../src/vercel/index.js';
import { uniqueChannelName } from '../../helper/identifier.js';
import { closeAllClients, pubsubClient } from '../../helper/pubsub-client.js';
import { foldWithProviderReducer } from '../../helper/ui-message-fold.js';
import { createMessageRecorder, withoutStateUpdates } from '../helpers.js';

const encoder = new TextEncoder();

/** A turn's Workflow Stream: the workflow's chunks as objects, and one model call's parts as bytes. */
const published: (VercelEvent | Uint8Array)[] = [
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
const reply: VercelEvent[] = [
  { type: 'start', messageId: 'msg_1' },
  { type: 'start-step' },
  { type: 'text-start', id: 'txt_1' },
  { type: 'text-delta', id: 'txt_1', delta: 'It is 21°C' },
  { type: 'text-delta', id: 'txt_1', delta: ' in London.' },
  { type: 'text-end', id: 'txt_1' },
  { type: 'finish-step' },
  { type: 'finish', finishReason: 'stop' },
];

/**
 * The chunks a subscriber reads off the adapter's messages. A whole message
 * carries its chunk as `data`; a patch appends to the text delta its stream
 * opened with, so it reads back as that delta carrying the appended text.
 * @param messages - The messages, in channel order.
 * @returns The chunks.
 */
const chunksOf = (messages: Ably.InboundMessage[]): VercelEvent[] => {
  const opened = new Map<string | undefined, VercelEvent>();
  return withoutStateUpdates(messages)
    .filter((m) => m.name === VERCEL_MESSAGE_NAME)
    .map((m): VercelEvent => {
      if (m.action !== 'message.patch') {
        // CAST: the Vercel relay adapter publishes each chunk as a message's data.
        const chunk = m.data as VercelEvent;
        opened.set(m.serial, chunk);
        return chunk;
      }
      const delta = opened.get(m.serial);
      if (delta?.type !== 'text-delta')
        throw new Error(`a patch to a message that opened no text: ${String(m.serial)}`);
      return { ...delta, delta: (m.patches?.data ?? []).map((op) => String(op.data)).join('') };
    });
};

const isChunk = (e: VercelEvent): e is AI.UIMessageChunk => e.type !== 'user-message';

// CAST: the chunk a message carries, read only for its type.
const typeOf = (m: Ably.InboundMessage): string | undefined => (m.data as { type?: string } | undefined)?.type;

const isFinish = (messages: Ably.InboundMessage[]): boolean => messages.some((m) => typeOf(m) === 'finish');

describe("Vercel relay adapter for Temporal's AI SDK plugin over Ably", () => {
  afterEach(() => {
    closeAllClients();
  });

  it('relays a turn of model parts and workflow chunks across a checkpoint that cuts its text, on one message', async () => {
    const name = uniqueChannelName('vercel');
    const clientChannel = pubsubClient().channels.get(name);
    const recorder = createMessageRecorder();
    await clientChannel.subscribe(recorder.record);

    // Each relay activity attempt gets its own adapter from the factory. The
    // first checkpoints after the text's first delta and then fails, so the
    // relay aborts it, and the handoff it stored in workflow history comes
    // back to the next attempt as JSON.
    const factory = vercelTemporalRelayAdapter();
    const agentChannel = pubsubClient().channels.get(name);
    // eslint-disable-next-line unicorn/no-null -- the relay passes null when a route starts
    const first = factory(agentChannel, null);
    for (const [offset, data] of published.slice(0, 5).entries()) first.write({ topic: 'turn', offset, data });
    const checkpoint = await first.flush();
    first.abort();
    // eslint-disable-next-line unicorn/prefer-structured-clone -- workflow history stores JSON, which structuredClone does not model
    const stored: unknown = JSON.parse(JSON.stringify(checkpoint.handoff));
    // CAST: what the relay reads back from history is the JSON it stored.
    const second = factory(agentChannel, stored as RelayJsonValue);
    for (const [offset, data] of published.slice(5).entries())
      second.write({ topic: 'turn', offset: 5 + offset, data });
    await second.close();
    await recorder.waitFor(isFinish);

    const chunks = chunksOf(recorder.messages);
    expect(chunks).toStrictEqual(reply);
    const opened = recorder.messages.find((m) => typeOf(m) === 'text-delta');
    const patches = recorder.messages.filter((m) => m.action === 'message.patch');
    expect(patches.map((m) => [m.serial, m.patches?.data])).toEqual([
      [opened?.serial, [{ op: 'append', path: '/delta', data: ' in London.' }]],
    ]);
    const message = await foldWithProviderReducer(chunks.filter(isChunk));
    expect(message?.parts.find((p): p is AI.TextUIPart => p.type === 'text')?.text).toBe('It is 21°C in London.');
  });
});
