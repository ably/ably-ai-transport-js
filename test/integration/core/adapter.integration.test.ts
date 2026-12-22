/**
 * The agent adapter over a real Ably channel, read by plain Pub/Sub
 * subscribers, with the application holding the channel through ably-js.
 *
 * Every scenario here needs the platform: `message.patch` delivery, the
 * whole message a late joiner receives for a stream in flight, `untilAttach`
 * paging, the serial an ack returns, rewind, the update a message stream
 * repairs its message with, the update that sets the state a stream ends in,
 * with the stored message that keeps it, and the form a patch's operations
 * are delivered in.
 *
 * The adapter is built with the test helper's `testAdapter`, composed from the
 * SDK's internals as each provider composes its own: every public adapter
 * factory belongs to a provider, and this suite writes the test events so that
 * nothing on screen does.
 */

import type * as Ably from '@ably/pubsub-core';
import { Message } from '@ably/pubsub-server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createAgentAdapter, createEventReader, ErrorCode, type MessageDelivery } from '../../../src/index.js';
// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- no entry point exports the version, which the agent header is asserted to carry
import { VERSION } from '../../../src/version.js';
import { uniqueChannelName } from '../../helper/identifier.js';
import { closeAllClients, pubsubClient } from '../../helper/pubsub-client.js';
import {
  streamOf,
  TEST_MESSAGE_NAME,
  testAdapter,
  type TestEvent,
  testFormat,
  textEvents,
} from '../../helper/test-events.js';
import { controlledStream, createMessageRecorder, drainHistory, failFirstPatch } from '../helpers.js';

/**
 * The event a message carries as `data`.
 * @param message - The message.
 * @returns Its event.
 */
// CAST: every message the test adapter publishes carries a TestEvent as data.
const eventOf = (message: Ably.Message | undefined): TestEvent | undefined => message?.data as TestEvent | undefined;

const isTextEnd = (messages: Ably.InboundMessage[]): boolean => messages.some((m) => eventOf(m)?.type === 'text-end');

describe('agent adapter over Ably', () => {
  afterEach(() => {
    closeAllClients();
  });

  it('streams a reply a subscriber reads as messages and patches, yielding each event with the serial it landed on', async () => {
    const name = uniqueChannelName();
    const agentChannel = pubsubClient().channels.get(name);
    const clientChannel = pubsubClient().channels.get(name);
    const recorder = createMessageRecorder();
    await clientChannel.subscribe(recorder.record);

    const { serial: sentSerial } = await testAdapter(clientChannel).send({ type: 'note', text: 'Weather?' });
    const serials: (string | undefined)[] = [];
    for await (const { serial } of testAdapter(agentChannel).pipeEach(
      streamOf(...textEvents('m1', 'The weather', ' is mild.')),
    )) {
      serials.push(serial);
    }
    await recorder.waitFor(isTextEnd);

    // Each event travels whole as a message's data, except a stream's later
    // deltas, which patch the message its first delta opened. That message
    // says its stream is streaming, and an update of it, carrying the whole
    // message, says the stream is complete before the end event arrives.
    const [note, start, opened, patch, ended, end] = recorder.messages;
    expect(recorder.messages).toHaveLength(6);
    expect(note).toMatchObject({
      action: 'message.create',
      name: TEST_MESSAGE_NAME,
      serial: sentSerial,
      data: { type: 'note', text: 'Weather?' },
    });
    expect(start).toMatchObject({ action: 'message.create', data: { type: 'text-start', id: 'm1' } });
    expect(opened).toMatchObject({
      action: 'message.create',
      data: { type: 'text-delta', id: 'm1', delta: 'The weather' },
      extras: { ai: { streamState: 'streaming' } },
    });
    expect(patch?.action).toBe('message.patch');
    expect(patch?.serial).toBe(opened?.serial);
    expect(patch?.patches?.data).toEqual([{ op: 'append', path: '/delta', data: ' is mild.' }]);
    expect(ended).toMatchObject({
      action: 'message.update',
      serial: opened?.serial,
      data: { type: 'text-delta', id: 'm1', delta: 'The weather is mild.' },
      extras: { ai: { streamState: 'complete' } },
    });
    expect(end).toMatchObject({ action: 'message.create', data: { type: 'text-end', id: 'm1' } });
    expect(serials).toEqual([start?.serial, opened?.serial, opened?.serial, end?.serial]);
  });

  it('gives a subscriber that applies each patch to the message it patches the whole text', async () => {
    const name = uniqueChannelName();
    const channel = pubsubClient().channels.get(name);
    const latest = new Map<string, Ably.Message>();
    const recorder = createMessageRecorder();
    await channel.subscribe((message) => {
      const known = latest.get(message.serial ?? '');
      latest.set(
        message.serial ?? '',
        message.action === 'message.patch' && known ? Message.applyPatch(known, message) : message,
      );
      recorder.record(message);
    });

    await testAdapter(pubsubClient().channels.get(name)).pipe(
      streamOf(...textEvents('m1', 'The', ' weather', ' is', ' mild.')),
    );
    await recorder.waitFor(isTextEnd);

    expect(recorder.messages.filter((m) => m.action === 'message.patch')).toHaveLength(3);
    expect([...latest.values()].map((m) => eventOf(m))).toEqual([
      { type: 'text-start', id: 'm1' },
      { type: 'text-delta', id: 'm1', delta: 'The weather is mild.' },
      { type: 'text-end', id: 'm1' },
    ]);
  });

  it('gives a subscriber that subscribes mid-stream the content so far as one delta', async () => {
    const name = uniqueChannelName();
    const adapter = testAdapter(pubsubClient().channels.get(name));
    const { source, push, finish } = controlledStream<TestEvent>();
    const piping = adapter.pipe(source);

    const earlyChannel = pubsubClient().channels.get(name);
    const early = createMessageRecorder();
    await earlyChannel.subscribe(early.record);
    push({ type: 'text-start', id: 'm1' });
    push({ type: 'text-delta', id: 'm1', delta: 'The' });
    push({ type: 'text-delta', id: 'm1', delta: ' weather' });
    await early.waitFor((messages) => messages.length === 3);

    const lateChannel = pubsubClient().channels.get(name);
    const late = createMessageRecorder();
    await lateChannel.subscribe(late.record);
    push({ type: 'text-delta', id: 'm1', delta: ' is' });
    push({ type: 'text-delta', id: 'm1', delta: ' mild.' });
    push({ type: 'text-end', id: 'm1' });
    finish();
    await piping;
    await late.waitFor(isTextEnd);

    // The late subscriber's first delivery for the stream's message is the
    // whole message so far, which a later patch applies to.
    const [whole, patch, ended, end] = late.messages;
    expect(late.messages).toHaveLength(4);
    expect(ended).toMatchObject({ action: 'message.update', extras: { ai: { streamState: 'complete' } } });
    expect(whole).toMatchObject({
      action: 'message.update',
      serial: early.messages[1]?.serial,
      data: { type: 'text-delta', id: 'm1', delta: 'The weather is' },
    });
    expect(patch?.action).toBe('message.patch');
    if (whole === undefined || patch === undefined) throw new Error('missing delivery');
    expect(eventOf(Message.applyPatch(whole, patch))).toEqual({
      type: 'text-delta',
      id: 'm1',
      delta: 'The weather is mild.',
    });
    expect(eventOf(end)).toEqual({ type: 'text-end', id: 'm1' });
  });

  it('reads the events the agent wrote with an event reader: live, from mid-stream, and from history', async () => {
    const name = uniqueChannelName();
    const adapter = testAdapter(pubsubClient().channels.get(name));
    const { source, push, finish } = controlledStream<TestEvent>();
    const piping = adapter.pipe(source);
    const reading = async () => {
      const reader = createEventReader(testFormat);
      const events: TestEvent[] = [];
      const recorder = createMessageRecorder();
      await pubsubClient()
        .channels.get(name)
        .subscribe((message) => {
          const read = reader.read(message);
          if (read !== undefined) events.push(read.event);
          recorder.record(message);
        });
      return { events, recorder };
    };

    const early = await reading();
    push({ type: 'text-start', id: 'm1' });
    push({ type: 'text-delta', id: 'm1', delta: 'The' });
    push({ type: 'text-delta', id: 'm1', delta: ' weather' });
    await early.recorder.waitFor((messages) => messages.length === 3);
    const late = await reading();
    push({ type: 'text-delta', id: 'm1', delta: ' is mild.' });
    push({ type: 'text-end', id: 'm1' });
    finish();
    await piping;
    await Promise.all([early.recorder.waitFor(isTextEnd), late.recorder.waitFor(isTextEnd)]);

    expect(early.events).toEqual(textEvents('m1', 'The', ' weather', ' is mild.'));
    // The late subscriber's first delivery of the stream's message is the
    // whole message so far, so its deltas split the text where the platform
    // chose and join to all of it.
    expect(late.events.map((event) => (event.type === 'text-delta' ? event.delta : '')).join('')).toBe(
      'The weather is mild.',
    );
    expect(late.events.at(-1)).toEqual({ type: 'text-end', id: 'm1' });

    const history = createEventReader(testFormat);
    const stored = await drainHistory(pubsubClient().channels.get(name));
    expect(stored.map((message) => history.read(message)?.event)).toEqual(textEvents('m1', 'The weather is mild.'));
  });

  it('gives a format’s read the operations of a patch as the agent wrote them: a set’s value, an append’s text, a remove', async () => {
    interface ToolEvent {
      type: 'tool';
      id: string;
      status: string;
      input: string;
      note?: string;
      result?: { ok: boolean };
    }
    const name = uniqueChannelName();
    const adapter = createAgentAdapter<ToolEvent>(pubsubClient().channels.get(name), {
      name: 'tool-events',
      // eslint-disable-next-line @typescript-eslint/promise-function-async -- a format's write returns its write without awaiting it, so writes are made in call order
      write: (out, event) =>
        out.patch(event.id, event, [
          { op: 'set', path: '/status', data: event.status },
          { op: 'append', path: '/input', data: event.input },
          { op: 'set', path: '/result', data: event.result },
          { op: 'remove', path: '/note' },
        ]),
    });
    const reader = createEventReader<MessageDelivery>({ name: 'tool-events', read: (delivery) => delivery });
    const deliveries: MessageDelivery[] = [];
    const recorder = createMessageRecorder();
    await pubsubClient()
      .channels.get(name)
      .subscribe((message) => {
        const read = reader.read(message);
        if (read !== undefined) deliveries.push(read.event);
        recorder.record(message);
      });

    const writer = adapter.newWriter();
    writer.write({ type: 'tool', id: 'c1', status: 'pending', input: '{"a"', note: 'n' });
    writer.write({ type: 'tool', id: 'c1', status: 'running', input: ':1}', result: { ok: true } });
    await writer.close();
    await recorder.waitFor((messages) => messages.length === 2);

    expect(recorder.messages.map((m) => m.action)).toEqual(['message.create', 'message.patch']);
    expect(deliveries.map((delivery) => delivery.operations)).toEqual([
      [{ op: 'set', data: { type: 'tool', id: 'c1', status: 'pending', input: '{"a"', note: 'n' } }],
      [
        { op: 'set', path: '/status', data: 'running' },
        { op: 'append', path: '/input', data: ':1}' },
        { op: 'set', path: '/result', data: { ok: true } },
        { op: 'remove', path: '/note' },
      ],
    ]);
    expect(deliveries[1]?.message.data).toEqual({
      type: 'tool',
      id: 'c1',
      status: 'running',
      input: '{"a":1}',
      result: { ok: true },
    });
  });

  it('reads history paged back from the attach point as what the agent produced, with the deltas joined', async () => {
    const name = uniqueChannelName();
    await testAdapter(pubsubClient().channels.get(name)).pipe(
      streamOf(...textEvents('m1', 'The weather', ' is mild.')),
    );

    const channel = pubsubClient().channels.get(name);
    await channel.attach();
    const messages: Ably.InboundMessage[] = [];
    let page = await channel.history({ untilAttach: true, limit: 1 });
    messages.push(...page.items);
    while (page.hasNext()) {
      const next = await page.next();
      if (!next) break;
      page = next;
      messages.push(...page.items);
    }

    // Pages arrive newest first. The stream's message is stored whole, as
    // the latest version of the message its first delta opened.
    const inOrder = messages.toReversed();
    expect(inOrder.map((m) => m.action)).toEqual(['message.create', 'message.update', 'message.create']);
    expect(inOrder.map((m) => eventOf(m))).toEqual([
      { type: 'text-start', id: 'm1' },
      { type: 'text-delta', id: 'm1', delta: 'The weather is mild.' },
      { type: 'text-end', id: 'm1' },
    ]);
  });

  it('delivers the application’s own publish and another adapter’s untouched, told apart by name', async () => {
    const name = uniqueChannelName();
    const channel = pubsubClient().channels.get(name);
    const recorder = createMessageRecorder();
    await channel.subscribe(recorder.record);

    const publisher = pubsubClient().channels.get(name);
    await publisher.publish({ name: 'chat.typing', data: { user: 'u1' } });
    await testAdapter(publisher, { name: 'other-events' }).send({ type: 'note', text: 'not yours' });
    await testAdapter(publisher).send({ type: 'note', text: 'yours' });
    await recorder.waitFor((messages) => messages.length === 3);

    expect(recorder.messages.map((m) => [m.name, m.data as unknown])).toEqual([
      ['chat.typing', { user: 'u1' }],
      ['other-events', { type: 'note', text: 'not yours' }],
      [TEST_MESSAGE_NAME, { type: 'note', text: 'yours' }],
    ]);
    expect(recorder.messages.filter((m) => m.name === TEST_MESSAGE_NAME).map((m) => eventOf(m))).toEqual([
      { type: 'note', text: 'yours' },
    ]);
  });

  it('repairs a stream whose patch failed with one update, so a subscriber and history hold the whole text', async () => {
    const name = uniqueChannelName();
    const recorder = createMessageRecorder();
    await pubsubClient().channels.get(name).subscribe(recorder.record);
    const agentChannel = pubsubClient().channels.get(name);
    // The first delta is a publish; the injected failure hits the second,
    // which is the stream's first patch.
    failFirstPatch(agentChannel, new Error('injected patch failure'));

    await testAdapter(agentChannel).pipe(streamOf(...textEvents('m1', 'The weather', ' is', ' mild', ' today.')));
    await recorder.waitFor(isTextEnd);

    // The subscriber reads the repair as the whole message.
    const opened = recorder.messages[1];
    const repair = recorder.messages.find((m) => m.action === 'message.update');
    expect(repair?.serial).toBe(opened?.serial);
    expect(eventOf(repair)).toEqual({ type: 'text-delta', id: 'm1', delta: 'The weather is mild today.' });

    const history = await drainHistory(pubsubClient().channels.get(name));
    expect(history.map((m) => eventOf(m))).toEqual([
      { type: 'text-start', id: 'm1' },
      { type: 'text-delta', id: 'm1', delta: 'The weather is mild today.' },
      { type: 'text-end', id: 'm1' },
    ]);
  });

  it('stops a pipe on its signal, writes no further event, and sets the stream it left open aborted', async () => {
    const name = uniqueChannelName();
    const controller = new AbortController();
    const source = new ReadableStream<TestEvent>({
      start: (c) => {
        c.enqueue({ type: 'text-start', id: 'm1' });
        c.enqueue({ type: 'text-delta', id: 'm1', delta: 'partial' });
        // Never closes: the pipe ends only by signal.
      },
    });
    const piping = testAdapter(pubsubClient().channels.get(name)).pipe(source, {
      signal: controller.signal,
    });

    const channel = pubsubClient().channels.get(name);
    const recorder = createMessageRecorder();
    await channel.subscribe(recorder.record);
    // Wait for the delta, which is the last thing the pipe writes.
    await recorder.waitFor((messages) => messages.some((m) => eventOf(m)?.type === 'text-delta'));
    const outcome = expect(piping).rejects.toBeErrorInfoWithCode(ErrorCode.OperationCancelled);
    controller.abort();
    await outcome;

    // The start, and the message the first delta opened, are all that reached
    // the channel. No event ends the stream, so the pipe set its message
    // aborted, and history keeps that.
    const history = await drainHistory(pubsubClient().channels.get(name));
    expect(history.map((m) => eventOf(m))).toEqual([
      { type: 'text-start', id: 'm1' },
      { type: 'text-delta', id: 'm1', delta: 'partial' },
    ]);
    expect(history[1]?.extras).toMatchObject({ ai: { streamState: 'aborted' } });
  });

  it('catches up mid-reply by rewinding to the prompt serial, reading the reply whole and in order', async () => {
    const name = uniqueChannelName();
    const agentChannel = pubsubClient().channels.get(name);
    const adapter = testAdapter(agentChannel);

    // A watcher that is attached from the start, so the test knows when the
    // reply's first deltas have reached the channel.
    const watched = createMessageRecorder();
    await pubsubClient().channels.get(name).subscribe(watched.record);

    const { serial: promptSerial } = await adapter.send({ type: 'note', text: 'What is the weather?' });
    if (promptSerial === undefined) throw new Error('the prompt landed on no serial');
    const { source, push, finish } = controlledStream<TestEvent>();
    const piping = adapter.pipe(source);
    push({ type: 'text-start', id: 'm1' });
    push({ type: 'text-delta', id: 'm1', delta: 'The' });
    push({ type: 'text-delta', id: 'm1', delta: ' weather' });
    await watched.waitFor((messages) => messages.some((m) => m.action === 'message.patch'));

    // A second client joins mid-reply and rewinds to just after the prompt,
    // applying each patch to the message it patches.
    const lateChannel = pubsubClient().channels.get(name, { params: { rewind: promptSerial } });
    const latest = new Map<string, Ably.Message>();
    const caughtUp = createMessageRecorder();
    await lateChannel.subscribe((message) => {
      const known = latest.get(message.serial ?? '');
      latest.set(
        message.serial ?? '',
        message.action === 'message.patch' && known ? Message.applyPatch(known, message) : message,
      );
      caughtUp.record(message);
    });

    push({ type: 'text-delta', id: 'm1', delta: ' is mild.' });
    push({ type: 'text-end', id: 'm1' });
    finish();
    await piping;
    await caughtUp.waitFor(isTextEnd);

    // The prompt itself is not replayed. The reply's messages arrive in
    // order, and the deltas' message holds the whole text however the
    // platform delivered it.
    expect([...latest.values()].map((m) => eventOf(m))).toEqual([
      { type: 'text-start', id: 'm1' },
      { type: 'text-delta', id: 'm1', delta: 'The weather is mild.' },
      { type: 'text-end', id: 'm1' },
    ]);
  });

  it("writes a reply one event at a time, and a writer adopting the first one's handoff carries its message on, on the same serial", async () => {
    const name = uniqueChannelName();
    const clientChannel = pubsubClient().channels.get(name);
    const recorder = createMessageRecorder();
    await clientChannel.subscribe(recorder.record);

    const agentChannel = pubsubClient().channels.get(name);
    const adapter = testAdapter(agentChannel);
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

    // Every delta, from either writer, lands on the message the first delta
    // opened: one create, then a patch per later delta, then the update that
    // sets it complete.
    expect(closedOn).toBe(opened.serial);
    expect(carried.serial).toBe(opened.serial);
    const onStream = recorder.messages.filter((m) => m.serial === opened.serial);
    expect(onStream.map((m) => m.action)).toEqual([
      'message.create',
      'message.patch',
      'message.patch',
      'message.patch',
      'message.update',
    ]);
    expect(onStream.flatMap((m) => m.patches?.data?.map((op) => op.data as unknown) ?? [])).toEqual([
      ' is mild',
      ' today',
      '.',
    ]);

    const history = await drainHistory(pubsubClient().channels.get(name));
    expect(history.map((m) => eventOf(m))).toEqual([
      { type: 'text-start', id: 'm1' },
      { type: 'text-delta', id: 'm1', delta: 'The weather is mild today.' },
      { type: 'text-end', id: 'm1' },
    ]);
  });

  it('reports the SDK and its adapter through the Ably-Agent string of one signed time request on the first write', async () => {
    const client = pubsubClient();
    const request = vi.spyOn(client, 'request');
    const adapter = testAdapter(client.channels.get(uniqueChannelName()));

    await adapter.send({ type: 'note', text: 'one' });
    await adapter.send({ type: 'note', text: 'two' });

    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith('get', '/time', expect.any(Number));
    await expect(request.mock.results[0]?.value).resolves.toMatchObject({ success: true, statusCode: 200 });
    // CAST: `options` is an ably-js internal the public client type does not name; the agents are what the request carried.
    const { agents } = (client as unknown as { options: { agents?: Record<string, unknown> } }).options;
    expect(agents).toMatchObject({ 'ai-transport-js': VERSION, 'ai-transport-test': undefined });
  });
});
