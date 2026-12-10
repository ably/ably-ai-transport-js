import type * as Ably from '@ably/pubsub-core';
import { EventType } from '@ag-ui/core';
import { describe, expect, it, type Mock, vi } from 'vitest';

import { agUiAdapter } from '../../../src/ag-ui/index.js';
import { anthropicAdapter } from '../../../src/anthropic/index.js';
import { type ChannelWriter, createAgentAdapter } from '../../../src/core/adapter/index.js';
import { LogLevel } from '../../../src/logger.js';
import { openaiAdapter } from '../../../src/openai/index.js';
import { vercelAdapter } from '../../../src/vercel/index.js';
import { VERSION } from '../../../src/version.js';
import { recordingLogger } from '../../helper/logger.js';
import { createMockChannel, type MockChannel } from '../../helper/mock-channel.js';
import { flushMicrotasks } from '../../helper/streams.js';
import { streamOf, testAdapter, type TestEvent, testFormat, textEvents } from '../../helper/test-codec.js';

/** The fields of a `request()` response the usage report reads. */
type TimeResponse = Pick<Ably.HttpPaginatedResponse, 'success' | 'statusCode' | 'errorCode' | 'errorMessage'>;

/** The part of an ably-js client the usage report reads, as a test double. */
interface FakeClient {
  options: { agents?: Record<string, string | boolean | undefined> };
  request: Mock<(method: string, path: string, version: number) => Promise<TimeResponse>>;
}

const ok: TimeResponse = { success: true, statusCode: 200, errorCode: 0, errorMessage: '' };

/**
 * A mock channel with an ably-js-shaped `client`, as a `RealtimeChannel` has.
 * @param agents - The agents the client was created with.
 * @returns The channel and its client.
 */
const channelWithClient = (
  agents?: Record<string, string | boolean | undefined>,
): { channel: MockChannel; client: FakeClient } => {
  const client: FakeClient = { options: { agents }, request: vi.fn<FakeClient['request']>().mockResolvedValue(ok) };
  const channel = Object.assign(createMockChannel(), { client });
  return { channel, client };
};

describe('usage report', () => {
  it('adds the agents to the client and sends one time request on the first write', async () => {
    const { channel, client } = channelWithClient();

    await testAdapter(channel).pipe(streamOf(...textEvents('a', 'x', 'y')));
    await testAdapter(channel).send({ type: 'note', text: 'n' });

    expect(client.options.agents).toEqual({ 'ai-transport-js': VERSION, 'ai-transport-test': undefined });
    expect(client.request).toHaveBeenCalledTimes(1);
  });

  it('sends the time request through the client, which signs it, rather than its unsigned time()', async () => {
    const { channel, client } = channelWithClient();
    const time = vi.fn();
    Object.assign(client, { time });

    await testAdapter(channel).send({ type: 'note', text: 'n' });

    expect(client.request).toHaveBeenCalledWith('get', '/time', expect.any(Number));
    expect(time).not.toHaveBeenCalled();
  });

  it('sends nothing before the first write', () => {
    const { channel, client } = channelWithClient();
    testAdapter(channel);

    expect(client.request).not.toHaveBeenCalled();
    expect(client.options.agents).toBeUndefined();
  });

  it('keeps the agents the client already has', async () => {
    const { channel, client } = channelWithClient({ 'ably-pubsub-server': undefined, 'my-app': '2.0.0' });

    await testAdapter(channel).send({ type: 'note', text: 'n' });

    expect(client.options.agents).toEqual({
      'ably-pubsub-server': undefined,
      'my-app': '2.0.0',
      'ai-transport-js': VERSION,
      'ai-transport-test': undefined,
    });
  });

  it('sends no second time request for a client that already carries the agents', async () => {
    const { channel, client } = channelWithClient();

    await testAdapter(channel).send({ type: 'note', text: 'n' });
    await testAdapter(channel).send({ type: 'note', text: 'n' });

    expect(client.request).toHaveBeenCalledTimes(1);
  });

  it('reports again when another adapter writes through the same client', async () => {
    const { channel, client } = channelWithClient();

    await testAdapter(channel).send({ type: 'note', text: 'n' });
    await vercelAdapter(channel).send({ type: 'start' });

    expect(client.options.agents).toEqual({
      'ai-transport-js': VERSION,
      'ai-transport-test': undefined,
      'ai-transport-vercel': undefined,
    });
    expect(client.request).toHaveBeenCalledTimes(2);
  });

  it('reports when the client carries an older release of the SDK', async () => {
    const { channel, client } = channelWithClient({ 'ai-transport-js': '0.0.1', 'ai-transport-test': undefined });

    await testAdapter(channel).send({ type: 'note', text: 'n' });

    expect(client.options.agents).toEqual({ 'ai-transport-js': VERSION, 'ai-transport-test': undefined });
    expect(client.request).toHaveBeenCalledTimes(1);
  });

  it('reports when the first write opens a stream', async () => {
    const { channel, client } = channelWithClient();

    await testAdapter(channel).pipe(streamOf<TestEvent>({ type: 'text-delta', id: 'a', delta: 'x' }));

    expect(client.request).toHaveBeenCalledTimes(1);
  });

  it('reports when the first write carries on a stream from a handoff', async () => {
    const { channel, client } = channelWithClient();
    await channel.newMessageStream({ name: 'x', data: { type: 'text-delta', id: 'a', delta: 'x' } });
    const handoff = { streams: [{ key: 'a', serial: 'serial-1' }] };

    const writer = testAdapter(channel).adoptWriter(handoff);
    writer.write({ type: 'text-delta', id: 'a', delta: 'y' });
    await writer.close();

    expect(channel.streams[1]?.message.data).toEqual({ type: 'text-delta', id: 'a', delta: 'xy' });
    expect(client.request).toHaveBeenCalledTimes(1);
  });

  it('reports once across every kind of write', async () => {
    const { channel, client } = channelWithClient();
    const adapter = testAdapter(channel);

    await adapter.pipe(streamOf(...textEvents('a', 'x', 'y')));
    await adapter.send({ type: 'note', text: 'n' });
    const writer = adapter.newWriter();
    writer.write({ type: 'note', text: 'n' });
    await writer.close();

    expect(client.request).toHaveBeenCalledTimes(1);
  });

  it('reports nothing for an event the adapter keeps off the channel', async () => {
    const { channel, client } = channelWithClient();

    await testAdapter(channel).send({ type: 'ping' });

    expect(client.request).not.toHaveBeenCalled();
    expect(client.options.agents).toBeUndefined();
  });

  it.each([
    ['rejects', (client: FakeClient) => client.request.mockRejectedValue(new Error('offline'))],
    [
      'answers with an error status',
      (client: FakeClient) =>
        client.request.mockResolvedValue({
          success: false,
          statusCode: 401,
          errorCode: 40101,
          errorMessage: 'invalid credentials',
        }),
    ],
  ])('logs a time request that %s as failed without touching the write', async (_, fail) => {
    const { channel, client } = channelWithClient();
    fail(client);
    const { logger, messages } = recordingLogger(LogLevel.Warn);

    const { serial } = await testAdapter(channel, { logger }).send({ type: 'note', text: 'n' });
    await flushMicrotasks();

    expect(serial).toBe('serial-1');
    expect(client.request).toHaveBeenCalledTimes(1);
    expect(messages).toEqual(['reportUsage(); time request failed']);
  });

  it('writes as usual on a channel without a client', async () => {
    const channel = createMockChannel();

    const { serial } = await testAdapter(channel).send({ type: 'note', text: 'n' });

    expect(serial).toBe('serial-1');
  });

  it('writes as usual on a channel whose client is not shaped like ably-js', async () => {
    const client = { options: { agents: 'not-an-object' }, request: vi.fn() };
    const channel = Object.assign(createMockChannel(), { client });

    await testAdapter(channel).send({ type: 'note', text: 'n' });

    expect(client.request).not.toHaveBeenCalled();
    expect(client.options.agents).toBe('not-an-object');
  });

  it.each([
    [
      'createAgentAdapter',
      'ai-transport-custom',
      async (c: ChannelWriter) => createAgentAdapter(c, testFormat).send({ type: 'note', text: 'n' }),
    ],
    ['vercelAdapter', 'ai-transport-vercel', async (c: ChannelWriter) => vercelAdapter(c).send({ type: 'start' })],
    [
      'openaiAdapter',
      'ai-transport-openai',
      async (c: ChannelWriter) => openaiAdapter(c).send({ type: 'input', items: [] }),
    ],
    [
      'anthropicAdapter',
      'ai-transport-anthropic',
      async (c: ChannelWriter) => anthropicAdapter(c).send({ type: 'input', messages: [] }),
    ],
    [
      'agUiAdapter',
      'ai-transport-ag-ui',
      async (c: ChannelWriter) => agUiAdapter(c).send({ type: EventType.RUN_STARTED, threadId: 't', runId: 'r' }),
    ],
  ])('%s reports its own adapter agent', async (_, agent, write) => {
    const { channel, client } = channelWithClient();

    await write(channel);

    expect(client.options.agents).toEqual({ 'ai-transport-js': VERSION, [agent]: undefined });
    expect(client.request).toHaveBeenCalledTimes(1);
  });
});
