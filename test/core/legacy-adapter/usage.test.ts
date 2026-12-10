import type * as Ably from '@ably/pubsub-core';
import { EventType } from '@ag-ui/core';
import { describe, expect, it, type Mock, vi } from 'vitest';

import { agUiAdapter } from '../../../src/ag-ui/index.js';
import { anthropicAdapter } from '../../../src/anthropic/index.js';
import { type ChannelWriter, createAgentAdapter } from '../../../src/core/legacy-adapter/index.js';
import { withUsageReport } from '../../../src/core/legacy-adapter/usage.js';
import { LogLevel } from '../../../src/logger.js';
import { openaiAdapter } from '../../../src/openai/index.js';
import { vercelAdapter } from '../../../src/vercel/index.js';
import { VERSION } from '../../../src/version.js';
import { createMockChannel, type MockChannel } from '../../helper/legacy-mock-channel.js';
import { createTestCodec, streamOf, textEvents } from '../../helper/legacy-test-codec.js';
import { recordingLogger, silentLogger } from '../../helper/logger.js';
import { flushMicrotasks } from '../../helper/streams.js';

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
    const adapter = createAgentAdapter(channel, createTestCodec());

    await adapter.pipe(streamOf(...textEvents('a', 'x', 'y')));
    await adapter.send({ type: 'note', text: 'n' });

    expect(client.options.agents).toEqual({ 'ai-transport-js': VERSION, 'ai-transport-custom': undefined });
    expect(client.request).toHaveBeenCalledTimes(1);
  });

  it('sends the time request through the client, which signs it, rather than its unsigned time()', async () => {
    const { channel, client } = channelWithClient();
    const time = vi.fn();
    Object.assign(client, { time });

    await createAgentAdapter(channel, createTestCodec()).send({ type: 'note', text: 'n' });

    expect(client.request).toHaveBeenCalledWith('get', '/time', expect.any(Number));
    expect(time).not.toHaveBeenCalled();
  });

  it('sends nothing before the first write', () => {
    const { channel, client } = channelWithClient();
    const adapter = createAgentAdapter(channel, createTestCodec());

    adapter.newWriter();

    expect(client.request).not.toHaveBeenCalled();
    expect(client.options.agents).toBeUndefined();
  });

  it('keeps the agents the client already has', async () => {
    const { channel, client } = channelWithClient({ 'ably-pubsub-server': undefined, 'my-app': '2.0.0' });

    await createAgentAdapter(channel, createTestCodec()).send({ type: 'note', text: 'n' });

    expect(client.options.agents).toEqual({
      'ably-pubsub-server': undefined,
      'my-app': '2.0.0',
      'ai-transport-js': VERSION,
      'ai-transport-custom': undefined,
    });
  });

  it('sends no second time request for a client that already carries the agents', async () => {
    const { channel, client } = channelWithClient();

    await createAgentAdapter(channel, createTestCodec()).send({ type: 'note', text: 'n' });
    await createAgentAdapter(channel, createTestCodec()).send({ type: 'note', text: 'n' });

    expect(client.request).toHaveBeenCalledTimes(1);
  });

  it('reports again when another adapter writes through the same client', async () => {
    const { channel, client } = channelWithClient();

    await createAgentAdapter(channel, createTestCodec()).send({ type: 'note', text: 'n' });
    await withUsageReport(channel, 'ai-transport-other', silentLogger).publish({ name: 'x' });

    expect(client.options.agents).toEqual({
      'ai-transport-js': VERSION,
      'ai-transport-custom': undefined,
      'ai-transport-other': undefined,
    });
    expect(client.request).toHaveBeenCalledTimes(2);
  });

  it('reports when the client carries an older release of the SDK', async () => {
    const { channel, client } = channelWithClient({ 'ai-transport-js': '0.0.1', 'ai-transport-custom': undefined });

    await createAgentAdapter(channel, createTestCodec()).send({ type: 'note', text: 'n' });

    expect(client.options.agents).toEqual({ 'ai-transport-js': VERSION, 'ai-transport-custom': undefined });
    expect(client.request).toHaveBeenCalledTimes(1);
  });

  it.each(['appendMessage', 'updateMessage'] as const)('reports when the first write is %s', async (method) => {
    const { channel, client } = channelWithClient();
    const wrapped = withUsageReport(channel, 'ai-transport-custom', silentLogger);

    await wrapped[method]({ serial: 'serial-1', data: 'x' });

    expect(channel[method]).toHaveBeenCalledWith({ serial: 'serial-1', data: 'x' });
    expect(client.request).toHaveBeenCalledTimes(1);
  });

  it('does not report on a read', async () => {
    const { channel, client } = channelWithClient();
    await channel.publish({ name: 'x', data: 'a' });
    const wrapped = withUsageReport(channel, 'ai-transport-custom', silentLogger);

    await wrapped.getMessage?.('serial-1');

    expect(channel.getMessage).toHaveBeenCalledWith('serial-1');
    expect(client.request).not.toHaveBeenCalled();
  });

  it('keeps a channel without getMessage without one', () => {
    const mock = createMockChannel();
    const channel: ChannelWriter = {
      publish: mock.publish,
      appendMessage: mock.appendMessage,
      updateMessage: mock.updateMessage,
    };

    expect('getMessage' in withUsageReport(channel, 'ai-transport-custom', silentLogger)).toBe(false);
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

    const result = await createAgentAdapter(channel, createTestCodec(), { logger }).send({ type: 'note', text: 'n' });
    await flushMicrotasks();

    expect(result.serial).toBe('serial-1');
    expect(client.request).toHaveBeenCalledTimes(1);
    expect(messages).toEqual(['reportUsage(); time request failed']);
  });

  it('writes as usual on a channel without a client', async () => {
    const channel = createMockChannel();

    const result = await createAgentAdapter(channel, createTestCodec()).send({ type: 'note', text: 'n' });

    expect(result.serial).toBe('serial-1');
  });

  it('writes as usual on a channel whose client is not shaped like ably-js', async () => {
    const client = { options: { agents: 'not-an-object' }, request: vi.fn() };
    const channel = Object.assign(createMockChannel(), { client });

    await createAgentAdapter(channel, createTestCodec()).send({ type: 'note', text: 'n' });

    expect(client.request).not.toHaveBeenCalled();
    expect(client.options.agents).toBe('not-an-object');
  });

  it.each([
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
