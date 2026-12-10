/**
 * The agent adapter and the decoder over a real Ably channel, with the
 * application holding the channel through ably-js.
 *
 * Every scenario here needs the platform: append delivery, the full-content
 * update a late joiner receives, `untilAttach` paging, the serial an ack
 * returns, and `updateMessage` as a repair. The codec is a test one so
 * nothing on screen belongs to a provider.
 */

import type * as Ably from '@ably/pubsub-core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Delivery } from '../../../src/core/codec/index.js';
import { createDecoder } from '../../../src/core/decoder/index.js';
import { createAgentAdapter, type WrittenEvent } from '../../../src/core/legacy-adapter/index.js';
import { ErrorCode } from '../../../src/index.js';
import { VERSION } from '../../../src/version.js';
import { uniqueChannelName } from '../../helper/identifier.js';
import { createTestCodec, streamOf, type TestEvent, textEvents } from '../../helper/legacy-test-codec.js';
import { closeAllClients, pubsubClient } from '../../helper/pubsub-client.js';
import { controlledStream, createDeliveryRecorder, drainHistory, failingFirstAppend } from '../legacy-helpers.js';

const isTextEnd = (deliveries: { event?: TestEvent }[]): boolean =>
  deliveries.some((d) => d.event?.type === 'text-end');

describe('agent adapter and decoder over Ably', () => {
  afterEach(() => {
    closeAllClients();
  });

  it('streams a reply a subscriber decodes delta for delta, yielding each event with the serial it landed on', async () => {
    const name = uniqueChannelName();
    const agentChannel = pubsubClient().channels.get(name);
    const clientChannel = pubsubClient().channels.get(name);
    const decoder = createDecoder(createTestCodec());
    const recorder = createDeliveryRecorder<TestEvent>();
    decoder.onEvent(recorder.record);
    await clientChannel.subscribe(decoder.receive);

    const adapter = createAgentAdapter(agentChannel, createTestCodec());
    const sent = await createAgentAdapter(clientChannel, createTestCodec()).send({ type: 'note', text: 'Weather?' });
    const yielded: WrittenEvent<TestEvent>[] = [];
    for await (const published of adapter.pipeEach(streamOf(...textEvents('m1', 'The weather', ' is mild.')))) {
      yielded.push(published);
    }
    await recorder.waitFor(isTextEnd);

    expect(recorder.events()).toEqual([
      { type: 'note', text: 'Weather?' },
      ...textEvents('m1', 'The weather', ' is mild.'),
    ]);
    expect(recorder.deliveries[0]?.message.serial).toBe(sent.serial);
    // Both deltas land on the message the first one opened.
    const streamSerial = recorder.deliveries[2]?.message.serial;
    expect(yielded.map((p) => p.serial)).toEqual([
      recorder.deliveries[1]?.message.serial,
      streamSerial,
      streamSerial,
      recorder.deliveries[4]?.message.serial,
    ]);
  });

  it('gives a decoder that subscribes mid-stream the content so far as one delta', async () => {
    const name = uniqueChannelName();
    const adapter = createAgentAdapter(pubsubClient().channels.get(name), createTestCodec());
    const { source, push, finish } = controlledStream<TestEvent>();
    const piping = adapter.pipe(source);

    const earlyChannel = pubsubClient().channels.get(name);
    const early = createDecoder(createTestCodec());
    const earlyRecorder = createDeliveryRecorder<TestEvent>();
    early.onEvent(earlyRecorder.record);
    await earlyChannel.subscribe(early.receive);
    push({ type: 'text-start', id: 'm1' });
    push({ type: 'text-delta', id: 'm1', delta: 'The' });
    push({ type: 'text-delta', id: 'm1', delta: ' weather' });
    await earlyRecorder.waitFor((d) => d.length === 3);

    const lateChannel = pubsubClient().channels.get(name);
    const late = createDecoder(createTestCodec());
    const lateRecorder = createDeliveryRecorder<TestEvent>();
    late.onEvent(lateRecorder.record);
    await lateChannel.subscribe(late.receive);
    push({ type: 'text-delta', id: 'm1', delta: ' is mild.' });
    push({ type: 'text-end', id: 'm1' });
    finish();
    await piping;
    await lateRecorder.waitFor(isTextEnd);

    // The late decoder's first delivery for the deltas' message is the
    // platform's full-content update, which it hands on whole.
    expect(lateRecorder.events()).toEqual([
      { type: 'text-delta', id: 'm1', delta: 'The weather is mild.' },
      { type: 'text-end', id: 'm1' },
    ]);
  });

  it('decodes history paged back from the attach point into what the agent produced, with the deltas joined', async () => {
    const name = uniqueChannelName();
    await createAgentAdapter(pubsubClient().channels.get(name), createTestCodec()).pipe(
      streamOf(...textEvents('m1', 'The weather', ' is mild.')),
    );

    const channel = pubsubClient().channels.get(name);
    await channel.attach();
    const decoder = createDecoder(createTestCodec());
    const messages: Ably.InboundMessage[] = [];
    let page = await channel.history({ untilAttach: true, limit: 1 });
    messages.push(...page.items);
    while (page.hasNext()) {
      const next = await page.next();
      if (!next) break;
      page = next;
      messages.push(...page.items);
    }
    // Pages arrive newest first; the decoder takes them in that order and
    // the application puts what it decoded back in channel order.
    const decoded = messages.flatMap((m) => decoder.decode(m)).toReversed();
    expect(decoded.map((d) => d.event)).toEqual([
      { type: 'text-start', id: 'm1' },
      { type: 'text-delta', id: 'm1', delta: 'The weather is mild.' },
      { type: 'text-end', id: 'm1' },
    ]);
  });

  it('delivers the application’s own publish and another codec’s with no event', async () => {
    const name = uniqueChannelName();
    const channel = pubsubClient().channels.get(name);
    const decoder = createDecoder(createTestCodec());
    const recorder = createDeliveryRecorder<TestEvent>();
    decoder.onEvent(recorder.record);
    await channel.subscribe(decoder.receive);

    const publisher = pubsubClient().channels.get(name);
    await publisher.publish({ name: 'chat.typing', data: { user: 'u1' } });
    await createAgentAdapter(publisher, createTestCodec('other-codec')).send({
      type: 'note',
      text: 'not yours',
    });
    await createAgentAdapter(publisher, createTestCodec()).send({ type: 'note', text: 'yours' });
    await recorder.waitFor((d) => d.length === 3);

    expect(recorder.deliveries.map((d: Delivery<TestEvent>) => d.event)).toEqual([
      undefined,
      undefined,
      { type: 'note', text: 'yours' },
    ]);
    expect(recorder.deliveries[0]?.message.name).toBe('chat.typing');
  });

  it('repairs a stream whose append failed, so history holds the whole text', async () => {
    const name = uniqueChannelName();
    // The first delta is a publish; the injected failure hits the second,
    // which is the stream's first append.
    const flaky = failingFirstAppend(pubsubClient(), new Error('injected append failure'));
    const adapter = createAgentAdapter(flaky.channels.get(name), createTestCodec());
    // Drained to the end, so the repair runs before the stream's closer.
    const yielded: WrittenEvent<TestEvent>[] = [];
    for await (const published of adapter.pipeEach(streamOf(...textEvents('m1', 'The weather', ' is mild.')))) {
      yielded.push(published);
    }
    expect(yielded).toHaveLength(4);

    const channel = pubsubClient().channels.get(name);
    await channel.attach();
    const page = await channel.history({ untilAttach: true, limit: 10 });
    const decoder = createDecoder(createTestCodec());
    const decoded = page.items.flatMap((m) => decoder.decode(m)).toReversed();
    expect(decoded.map((d) => d.event)).toEqual([
      { type: 'text-start', id: 'm1' },
      { type: 'text-delta', id: 'm1', delta: 'The weather is mild.' },
      { type: 'text-end', id: 'm1' },
    ]);
  });

  it('stops a pipe on its signal and writes nothing more', async () => {
    const name = uniqueChannelName();
    const controller = new AbortController();
    const source = new ReadableStream<TestEvent>({
      start: (c) => {
        c.enqueue({ type: 'text-start', id: 'm1' });
        c.enqueue({ type: 'text-delta', id: 'm1', delta: 'partial' });
        // Never closes: the pipe ends only by signal.
      },
    });
    const piping = createAgentAdapter(pubsubClient().channels.get(name), createTestCodec()).pipe(source, {
      signal: controller.signal,
    });

    const channel = pubsubClient().channels.get(name);
    const decoder = createDecoder(createTestCodec());
    const recorder = createDeliveryRecorder<TestEvent>();
    decoder.onEvent(recorder.record);
    await channel.subscribe(decoder.receive);
    // Wait for the delta, which is the last thing the pipe writes.
    await recorder.waitFor((d) => d.some((x) => x.event?.type === 'text-delta'));
    const outcome = expect(piping).rejects.toBeErrorInfoWithCode(ErrorCode.OperationCancelled);
    controller.abort();
    await outcome;

    // The start, and the message the first delta opened, are all that reached
    // the channel.
    const reader = pubsubClient().channels.get(name);
    await reader.attach();
    const page = await reader.history({ untilAttach: true, limit: 10 });
    const historyDecoder = createDecoder(createTestCodec());
    const history = page.items.flatMap((m) => historyDecoder.decode(m)).toReversed();
    expect(history.map((d) => d.event)).toEqual([
      { type: 'text-start', id: 'm1' },
      { type: 'text-delta', id: 'm1', delta: 'partial' },
    ]);
  });

  it('delivers a delete with no event', async () => {
    const name = uniqueChannelName();
    const channel = pubsubClient().channels.get(name);
    const decoder = createDecoder(createTestCodec());
    const recorder = createDeliveryRecorder<TestEvent>();
    decoder.onEvent(recorder.record);
    await channel.subscribe(decoder.receive);

    const { serial } = await createAgentAdapter(pubsubClient().channels.get(name), createTestCodec()).send({
      type: 'note',
      text: 'to be removed',
    });
    await recorder.waitFor((d) => d.length === 1);
    if (serial === undefined) throw new Error('send returned no serial');
    await pubsubClient().channels.get(name).deleteMessage({ serial });
    await recorder.waitFor((d) => d.length === 2);

    const deletion = recorder.deliveries[1];
    expect(deletion?.event).toBeUndefined();
    expect(deletion?.message.action).toBe('message.delete');
    expect(deletion?.message.serial).toBe(serial);
  });

  it('catches up mid-reply by rewinding to the prompt serial, decoding the reply whole and in order', async () => {
    const name = uniqueChannelName();
    const agentChannel = pubsubClient().channels.get(name);
    const adapter = createAgentAdapter(agentChannel, createTestCodec());

    // A watcher that is attached from the start, so the test knows when the
    // reply's first deltas have reached the channel.
    const watcherChannel = pubsubClient().channels.get(name);
    const watcher = createDecoder(createTestCodec());
    const watched = createDeliveryRecorder<TestEvent>();
    watcher.onEvent(watched.record);
    await watcherChannel.subscribe(watcher.receive);

    const { serial: promptSerial } = await adapter.send({ type: 'note', text: 'What is the weather?' });
    if (promptSerial === undefined) throw new Error('send returned no serial');
    const { source, push, finish } = controlledStream<TestEvent>();
    const piping = adapter.pipe(source);
    push({ type: 'text-start', id: 'm1' });
    push({ type: 'text-delta', id: 'm1', delta: 'The' });
    push({ type: 'text-delta', id: 'm1', delta: ' weather' });
    await watched.waitFor((d) => d.filter((x) => x.event?.type === 'text-delta').length === 2);

    // A second client joins mid-reply and rewinds to just after the prompt.
    const lateChannel = pubsubClient().channels.get(name, { params: { rewind: promptSerial } });
    const late = createDecoder(createTestCodec());
    const caughtUp = createDeliveryRecorder<TestEvent>();
    late.onEvent(caughtUp.record);
    await lateChannel.subscribe(late.receive);

    push({ type: 'text-delta', id: 'm1', delta: ' is mild.' });
    push({ type: 'text-end', id: 'm1' });
    finish();
    await piping;
    await caughtUp.waitFor(isTextEnd);

    // The prompt itself is not replayed. The reply arrives in order, and its
    // deltas join to the whole text however the platform grouped them.
    const events = caughtUp.events();
    expect(events[0]).toEqual({ type: 'text-start', id: 'm1' });
    expect(events.at(-1)).toEqual({ type: 'text-end', id: 'm1' });
    const text = events.flatMap((e) => (e.type === 'text-delta' ? [e.delta] : [])).join('');
    expect(text).toBe('The weather is mild.');
    expect(events.some((e) => e.type === 'note')).toBe(false);
  });

  it("writes a reply one event at a time, and a writer adopting the first one's handoff carries its message on, on the same serial", async () => {
    const name = uniqueChannelName();
    const clientChannel = pubsubClient().channels.get(name);
    const decoder = createDecoder(createTestCodec());
    const recorder = createDeliveryRecorder<TestEvent>();
    decoder.onEvent(recorder.record);
    await clientChannel.subscribe(decoder.receive);

    const adapter = createAgentAdapter(pubsubClient().channels.get(name), createTestCodec());
    const first = adapter.newWriter();
    first.write({ type: 'text-start', id: 'm1' });
    first.write({ type: 'text-delta', id: 'm1', delta: 'The weather' });
    first.write({ type: 'text-delta', id: 'm1', delta: ' is mild' });
    // Each flush resolves with the serial of the message the last event landed on.
    const opened = await first.flush();
    const { serial: closedOn, handoff } = await first.close();

    // The handoff is what a relay stores with its checkpoint.
    const second = adapter.adoptWriter(handoff);
    second.write({ type: 'text-delta', id: 'm1', delta: ' today' });
    second.write({ type: 'text-delta', id: 'm1', delta: '.' });
    const carried = await second.flush();
    second.write({ type: 'text-end', id: 'm1' });
    await second.close();
    await recorder.waitFor(isTextEnd);

    // A subscriber decodes what one writer would have written.
    expect(recorder.events()).toEqual(textEvents('m1', 'The weather', ' is mild', ' today', '.'));
    // Every delta, from either writer, lands on the message the first delta opened.
    expect(opened.serial).toBe(recorder.deliveries[1]?.message.serial);
    expect(closedOn).toBe(opened.serial);
    expect(carried.serial).toBe(opened.serial);
    expect(recorder.deliveries[3]?.message.serial).toBe(opened.serial);

    const history = await drainHistory(pubsubClient().channels.get(name), createDecoder(createTestCodec()));
    expect(history.map((d) => d.event)).toEqual([
      { type: 'text-start', id: 'm1' },
      { type: 'text-delta', id: 'm1', delta: 'The weather is mild today.' },
      { type: 'text-end', id: 'm1' },
    ]);
  });

  it('reports the SDK and its adapter through the Ably-Agent string of one signed time request on the first write', async () => {
    const client = pubsubClient();
    const request = vi.spyOn(client, 'request');
    const adapter = createAgentAdapter(client.channels.get(uniqueChannelName()), createTestCodec());

    await adapter.send({ type: 'note', text: 'one' });
    await adapter.send({ type: 'note', text: 'two' });

    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith('get', '/time', expect.any(Number));
    await expect(request.mock.results[0]?.value).resolves.toMatchObject({ success: true, statusCode: 200 });
    // CAST: `options` is an ably-js internal the public client type does not name; the agents are what the request carried.
    const { agents } = (client as unknown as { options: { agents?: Record<string, unknown> } }).options;
    expect(agents).toMatchObject({ 'ai-transport-js': VERSION, 'ai-transport-custom': undefined });
  });
});
