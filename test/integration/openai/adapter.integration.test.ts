/**
 * The OpenAI Responses adapter over a real Ably channel.
 *
 * An agent pipes the two responses of a tool-calling turn, a client publishes
 * the function call's output as input, and a plain Pub/Sub subscriber rebuilds
 * every event in order. The platform is what makes these worth running: the
 * argument and text streams are patches to one message, and history returns
 * each stream's message whole with the text joined.
 */

import type * as Ably from '@ably/pubsub-core';
import type { Responses } from 'openai/resources/responses/responses';
import { afterEach, describe, expect, it } from 'vitest';

import type { AgentAdapter } from '../../../src/index.js';
import { OPENAI_MESSAGE_NAME, openaiAdapter, type OpenAIEvent } from '../../../src/openai/index.js';
import { uniqueChannelName } from '../../helper/identifier.js';
import { closeAllClients, pubsubClient } from '../../helper/pubsub-client.js';
import { streamOf } from '../../helper/test-events.js';
import { at, decodedOf, textResponse, toolCallResponse } from '../../openai/fixtures.js';
import { createMessageRecorder, drainHistory } from '../helpers.js';

const adapterOn = (name: string): AgentAdapter<OpenAIEvent> => openaiAdapter(pubsubClient().channels.get(name));

/**
 * The events a subscriber reads off the adapter's messages. A whole message
 * (a create, or an update from history or a late join) carries its event as
 * `data`; a patch appends to the `delta` of the event its stream opened with,
 * so it reads back as that event carrying the appended text.
 * @param messages - The messages, in channel order.
 * @returns The events.
 */
const eventsOf = (messages: Ably.InboundMessage[]): OpenAIEvent[] => {
  const opened = new Map<string | undefined, OpenAIEvent>();
  return messages
    .filter((m) => m.name === OPENAI_MESSAGE_NAME)
    .map((m): OpenAIEvent => {
      if (m.action !== 'message.patch') {
        // CAST: the OpenAI adapter publishes each event as a message's data.
        const event = m.data as OpenAIEvent;
        opened.set(m.serial, event);
        return event;
      }
      const delta = opened.get(m.serial);
      if (delta === undefined || !('delta' in delta)) throw new Error(`a patch to no delta: ${String(m.serial)}`);
      return { ...delta, delta: (m.patches?.data ?? []).map((op) => String(op.data)).join('') };
    });
};

/**
 * Events with their sequence numbers unset. A rebuilt delta carries its stream's
 * first delta's fields, sequence number included, so a comparison with what
 * the agent produced leaves the numbers out.
 * @param events - The events.
 * @returns The events, each with `sequence_number` unset.
 */
const unnumbered = (events: OpenAIEvent[]): object[] => events.map((e) => ({ ...e, sequence_number: undefined }));

// CAST: the event a message carries, read only for its type.
const typeOf = (m: Ably.InboundMessage): string | undefined => (m.data as { type?: string } | undefined)?.type;

const isDelta = (e: OpenAIEvent): boolean => e.type === 'response.output_text.delta';

const completions = (messages: Ably.InboundMessage[]): number =>
  eventsOf(messages).filter((e) => e.type === 'response.completed').length;

describe('OpenAI adapter over Ably', () => {
  afterEach(() => {
    closeAllClients();
  });

  it('pipes a response through openaiAdapter that a subscriber rebuilds event for event', async () => {
    const name = uniqueChannelName('openai');
    const recorder = createMessageRecorder();
    await pubsubClient().channels.get(name).subscribe(recorder.record);

    await openaiAdapter(pubsubClient().channels.get(name)).pipe(streamOf(...textResponse));
    await recorder.waitFor((messages) => completions(messages) === 1);

    expect(unnumbered(eventsOf(recorder.messages))).toStrictEqual(unnumbered(decodedOf(textResponse)));
  });

  it('streams a tool call, its output as input, and the answer, event for event', async () => {
    const name = uniqueChannelName('openai');
    const agentChannel = pubsubClient().channels.get(name);
    const clientChannel = pubsubClient().channels.get(name);
    const recorder = createMessageRecorder();
    await clientChannel.subscribe(recorder.record);

    const first = await openaiAdapter(agentChannel).pipe(streamOf(...toolCallResponse));
    await recorder.waitFor((messages) => completions(messages) === 1);

    const items: Responses.ResponseInputItem[] = [
      { type: 'function_call_output', call_id: 'call_1', output: '{"temp":21}' },
    ];
    const sentSerial = await openaiAdapter(clientChannel).write({ type: 'input', items });
    const second = await openaiAdapter(agentChannel).pipe(streamOf(...textResponse));
    await recorder.waitFor((messages) => completions(messages) === 2);

    // Each Response's completion is its last publish, so its serial is the pipe's.
    const completed = recorder.messages.filter((m) => typeOf(m) === 'response.completed');
    expect([first.lastPublishSerial, second.lastPublishSerial]).toEqual(completed.map((m) => m.serial));
    expect(unnumbered(eventsOf(recorder.messages))).toStrictEqual(
      unnumbered([...decodedOf(toolCallResponse), { type: 'input', items }, ...decodedOf(textResponse)]),
    );
    const input = recorder.messages.find((m) => typeOf(m) === 'input');
    expect(input?.serial).toBe(sentSerial);

    // The raw shape: a whole event as the message's data, nested values as
    // they were, and nothing under extras. A later delta is a patch that
    // appends its text at `/delta` in the message its stream's first delta
    // opened.
    const added = recorder.messages.find((m) => typeOf(m) === 'response.output_item.added');
    expect(added?.data).toStrictEqual(at(toolCallResponse, 1));
    expect(added?.extras).toBeUndefined();
    const opened = recorder.messages.find((m) => typeOf(m) === 'response.output_text.delta');
    expect(opened?.data).toStrictEqual(at(textResponse, 3));
    const patch = recorder.messages.find((m) => m.action === 'message.patch' && m.serial === opened?.serial);
    expect(patch?.patches?.data).toEqual([{ op: 'append', path: '/delta', data: ' in London.' }]);
  });

  it('reads a finished response from history as the events the agent produced, with the text deltas joined', async () => {
    const name = uniqueChannelName('openai');
    await adapterOn(name).pipe(streamOf(...textResponse));

    // Every event reads back as itself except the text deltas, which share
    // one message and come back as the first delta carrying the joined text.
    const history = await drainHistory(pubsubClient().channels.get(name));
    const expected = decodedOf(textResponse);
    expect(eventsOf(history)).toStrictEqual([
      expected[0],
      expected[1],
      { ...at(expected, 2), delta: 'It is 21°C in London.' },
      ...expected.slice(4),
    ]);
    expect(history[2]?.action).toBe('message.update');
  });

  it('writes a response event by event through two adapters, the second adopting the text the first stopped in', async () => {
    const name = uniqueChannelName('openai');
    const recorder = createMessageRecorder();
    await pubsubClient().channels.get(name).subscribe(recorder.record);

    // The first adapter stops after the text's first delta.
    const agentChannel = pubsubClient().channels.get(name);
    const first = openaiAdapter(agentChannel);
    for (const event of textResponse.slice(0, 4)) await first.write(event);
    const { handoff } = await first.close();
    const second = openaiAdapter(agentChannel, { handoff });
    for (const event of textResponse.slice(4)) await second.write(event);
    await second.close();
    await recorder.waitFor((messages) => completions(messages) === 1);

    const expected = decodedOf(textResponse);
    expect(unnumbered(eventsOf(recorder.messages))).toStrictEqual(unnumbered(expected));

    // The second adapter's delta patches the message the first adapter's
    // opened, so history holds the text as one delta carrying all of it,
    // and the other events as they were.
    const stored = eventsOf(await drainHistory(pubsubClient().channels.get(name)));
    expect(stored.filter((e) => isDelta(e))).toStrictEqual([{ ...at(expected, 2), delta: 'It is 21°C in London.' }]);
    expect(stored.filter((e) => !isDelta(e))).toStrictEqual(expected.filter((e) => !isDelta(e)));
  });
});
