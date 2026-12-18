/**
 * The Anthropic Messages adapter over a real Ably channel.
 *
 * An agent pipes a turn that thinks and calls a tool, a client publishes the
 * tool's result as input, and the agent pipes the answer, which searches the
 * web and cites it. A subscriber reads every event in order and folds each
 * turn with the SDK's own MessageStream. The platform is what makes these
 * worth running: each block's text streams as appends to one message, and
 * history returns it as one message with the text joined. A turn written
 * through two event writers appends to one message from both.
 */

import type * as Ably from '@ably/pubsub-core';
import { afterEach, describe, expect, it } from 'vitest';

import { ANTHROPIC_MESSAGE_NAME, anthropicAdapter, type AnthropicEvent } from '../../../src/anthropic/index.js';
import type { AgentAdapter } from '../../../src/index.js';
import { at, searchTurn, toolResult, toolTurn } from '../../anthropic/codec/fixtures.js';
import { foldWithMessageStream } from '../../helper/anthropic-fold.js';
import { uniqueChannelName } from '../../helper/identifier.js';
import { closeAllClients, pubsubClient } from '../../helper/pubsub-client.js';
import { streamOf } from '../../helper/test-codec.js';
import { createMessageRecorder, drainHistory, withoutStateUpdates } from '../helpers.js';

const adapterOn = (name: string): AgentAdapter<AnthropicEvent> => anthropicAdapter(pubsubClient().channels.get(name));

/**
 * The events a subscriber reads off the adapter's messages. A whole message
 * (a create, or an update from history or a late join) carries its event as
 * `data`; a patch appends to the text of the block delta its stream opened
 * with, so it reads back as that delta carrying the appended text.
 * @param messages - The messages, in channel order.
 * @returns The events.
 */
const eventsOf = (messages: Ably.InboundMessage[]): AnthropicEvent[] => {
  const opened = new Map<string | undefined, AnthropicEvent>();
  return withoutStateUpdates(messages)
    .filter((m) => m.name === ANTHROPIC_MESSAGE_NAME)
    .map((m): AnthropicEvent => {
      if (m.action !== 'message.patch') {
        // CAST: the Anthropic adapter publishes each event as a message's data.
        const event = m.data as AnthropicEvent;
        opened.set(m.serial, event);
        return event;
      }
      const event = opened.get(m.serial);
      const text = (m.patches?.data ?? []).map((op) => String(op.data)).join('');
      if (event?.type !== 'content_block_delta') throw new Error(`a patch to no delta: ${String(m.serial)}`);
      const { delta } = event;
      switch (delta.type) {
        case 'text_delta': {
          return { ...event, delta: { ...delta, text } };
        }
        case 'thinking_delta': {
          return { ...event, delta: { ...delta, thinking: text } };
        }
        case 'input_json_delta': {
          return { ...event, delta: { ...delta, partial_json: text } };
        }
        default: {
          throw new Error(`a patch to a ${delta.type}`);
        }
      }
    });
};

// CAST: the event a message carries, read only for its type.
const typeOf = (m: Ably.InboundMessage): string | undefined => (m.data as { type?: string } | undefined)?.type;

const stops = (messages: Ably.InboundMessage[]): number => messages.filter((m) => typeOf(m) === 'message_stop').length;

/**
 * The events without the signature and citation deltas, which are plain
 * publishes and can reach a subscriber ahead of an append still in flight.
 * @param events - The events.
 * @returns The events whose order the channel keeps.
 */
const ordered = (events: AnthropicEvent[]): AnthropicEvent[] =>
  events.filter(
    (e) =>
      e.type !== 'content_block_delta' || (e.delta.type !== 'signature_delta' && e.delta.type !== 'citations_delta'),
  );

const isTextDelta = (e: AnthropicEvent): boolean => e.type === 'content_block_delta' && e.delta.type === 'text_delta';

describe('Anthropic adapter over Ably', () => {
  afterEach(() => {
    closeAllClients();
  });

  it('streams a tool call, its result and the answer, and folds each turn to the agent’s Message', async () => {
    const name = uniqueChannelName('anthropic');
    const agentChannel = pubsubClient().channels.get(name);
    const clientChannel = pubsubClient().channels.get(name);
    const recorder = createMessageRecorder();
    await clientChannel.subscribe(recorder.record);

    const agent = anthropicAdapter(agentChannel);
    const first = await agent.pipe(streamOf(...toolTurn));
    await recorder.waitFor((d) => stops(d) === 1);

    const { serial: sentSerial } = await anthropicAdapter(clientChannel).send({ type: 'input', messages: toolResult });
    const second = await agent.pipe(streamOf(...searchTurn));
    await recorder.waitFor((d) => stops(d) === 2);

    // Each turn's message_stop is its last publish, so its serial is the pipe's.
    const stopped = recorder.messages.filter((m) => typeOf(m) === 'message_stop');
    expect([first.lastPublishSerial, second.lastPublishSerial]).toEqual(stopped.map((m) => m.serial));

    expect(ordered(eventsOf(recorder.messages))).toStrictEqual(
      ordered([...toolTurn, { type: 'input', messages: toolResult }, ...searchTurn]),
    );
    const input = recorder.messages.find((m) => typeOf(m) === 'input');
    expect(input?.serial).toBe(sentSerial);

    // The signature and the citation can arrive ahead of text before them,
    // and the reducer still builds the Messages the agent's stream built,
    // with both intact.
    expect(await foldWithMessageStream(eventsOf(recorder.messages))).toStrictEqual(
      await foldWithMessageStream([...toolTurn, ...searchTurn]),
    );

    // The raw shape: a block's first delta is a message carrying the event
    // whole, with only its stream's state under extras, and each later one a
    // patch that appends its text at the delta's text field.
    const opened = recorder.messages.find((m) => typeOf(m) === 'content_block_delta');
    expect(opened?.data).toStrictEqual(at(toolTurn, 2));
    expect(opened?.extras).toStrictEqual({ ai: { streamState: 'streaming' } });
    const patch = recorder.messages.find((m) => m.action === 'message.patch' && m.serial === opened?.serial);
    expect(patch?.patches?.data).toEqual([{ op: 'append', path: '/delta/thinking', data: 'the weather.' }]);
  });

  it('reads both turns from history with each block’s deltas joined, to the same Messages', async () => {
    const name = uniqueChannelName('anthropic');
    await adapterOn(name).pipe(streamOf(...toolTurn));
    await adapterOn(name).pipe(streamOf(...searchTurn));

    const events = eventsOf(await drainHistory(pubsubClient().channels.get(name)));

    // Each block's deltas come back as one delta carrying the joined text.
    expect(events.filter((e) => e.type === 'content_block_delta').map((e) => e.delta)).toEqual([
      { type: 'thinking_delta', thinking: 'The user wants the weather.' },
      { type: 'signature_delta', signature: 'EqQBCkYIBxgCKkA=' },
      { type: 'text_delta', text: 'Let me check London.' },
      { type: 'input_json_delta', partial_json: '{"city": "London"}' },
      { type: 'input_json_delta', partial_json: '{"query": "London weather"}' },
      { type: 'text_delta', text: 'It is 12°C and cloudy.' },
      expect.objectContaining({ type: 'citations_delta' }),
    ]);

    expect(await foldWithMessageStream(events)).toStrictEqual(
      await foldWithMessageStream([...toolTurn, ...searchTurn]),
    );
  });

  it('writes a turn event by event through two writers, the second adopting the text the first stopped in', async () => {
    const name = uniqueChannelName('anthropic');
    const clientChannel = pubsubClient().channels.get(name);
    const recorder = createMessageRecorder();
    await clientChannel.subscribe(recorder.record);

    // The first writer stops after the text block's first delta of two.
    const agentChannel = pubsubClient().channels.get(name);
    const adapter = anthropicAdapter(agentChannel);
    const first = adapter.newWriter();
    for (const event of toolTurn.slice(0, 8)) first.write(event);
    const { handoff } = await first.close();
    const second = adapter.adoptWriter(handoff);
    for (const event of toolTurn.slice(8)) second.write(event);
    await second.close();
    await recorder.waitFor((d) => stops(d) === 1);

    expect(ordered(eventsOf(recorder.messages))).toStrictEqual(ordered(toolTurn));
    const live = await foldWithMessageStream(eventsOf(recorder.messages));
    expect(live).toStrictEqual(await foldWithMessageStream(toolTurn));

    // The second writer's text delta patches the message the first writer's
    // opened, so history holds the text as one delta, and the SDK's reducer
    // folds it into the Message the live subscriber built.
    const opened = recorder.messages.find(
      (m) => m.action === 'message.create' && eventsOf([m]).some((e) => isTextDelta(e)),
    );
    const patch = recorder.messages.find((m) => m.action === 'message.patch' && m.serial === opened?.serial);
    expect(patch?.patches?.data).toEqual([{ op: 'append', path: '/delta/text', data: 'London.' }]);
    const history = await drainHistory(pubsubClient().channels.get(name));
    const events = eventsOf(history);
    expect(events.filter((e) => isTextDelta(e))).toHaveLength(1);
    expect(await foldWithMessageStream(events)).toStrictEqual(live);
  });
});
