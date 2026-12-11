import * as Ably from '@ably/pubsub-core';
import { describe, expect, it } from 'vitest';

import type { MessageHeaders, RelayEvent } from '../../../../src/core/agent/index.js';
import { ErrorCode } from '../../../../src/errors.js';
import { LogLevel } from '../../../../src/logger.js';
import { VERCEL_MESSAGE_NAME, type VercelEvent, vercelTemporalRelayAdapter } from '../../../../src/vercel/index.js';
import { recordingLogger } from '../../../helper/logger.js';
import { createMockChannel, headersOf, type MockChannel } from '../../../helper/mock-channel.js';
import { nextMacrotask } from '../../../helper/streams.js';
import { writesNamed } from '../../../helper/wire.js';

// eslint-disable-next-line unicorn/no-null -- the relay passes null when a route starts
const ROUTE_START = null;

const encoder = new TextEncoder();

const { publish, open, patch, close, ended } = writesNamed(VERCEL_MESSAGE_NAME);

/**
 * A model stream part as Temporal's AI SDK plugin publishes it to the Workflow Stream.
 * @param part - The part.
 * @param offset - Its offset in the Workflow Stream.
 * @returns The relay event.
 */
const modelPart = (part: unknown, offset: number): { topic: string; offset: number; data: Uint8Array } => ({
  topic: 'model',
  offset,
  data: encoder.encode(JSON.stringify(part)),
});

/**
 * A chunk the workflow published itself, as an object.
 * @param data - The chunk.
 * @param offset - Its offset in the Workflow Stream.
 * @returns The relay event.
 */
const turnChunk = (data: VercelEvent, offset: number): { topic: string; offset: number; data: VercelEvent } => ({
  topic: 'turn',
  offset,
  data,
});

/**
 * A value read back from workflow history: JSON, with no identity shared with what was stored.
 * @param value - The value the relay stored.
 * @returns A copy, as Temporal hands it back.
 */
const throughHistory = <T>(value: T): T => {
  // eslint-disable-next-line unicorn/prefer-structured-clone -- workflow history stores JSON, which structuredClone does not model
  const parsed: unknown = JSON.parse(JSON.stringify(value));
  // CAST: a JSON round trip of a JSON value gives back the same shape.
  return parsed as T;
};

const start = (messageId: string): VercelEvent => ({ type: 'start', messageId });

/**
 * The chunks the mock channel's publishes carried.
 * @param channel - The mock channel.
 * @returns Each publish's data, in order.
 */
const published = (channel: MockChannel): unknown[] => channel.publishCalls.map((m: Ably.Message): unknown => m.data);

/** One of each chunk a workflow can publish that the model's parts do not cover. */
const workflowChunks: VercelEvent[] = [
  { type: 'start', messageId: 'msg_1' },
  { type: 'start-step' },
  { type: 'tool-input-available', toolCallId: 'c1', toolName: 'weather', input: { city: 'London' } },
  { type: 'tool-input-error', toolCallId: 'c2', toolName: 'weather', input: '{bad', errorText: 'bad input' },
  { type: 'tool-output-available', toolCallId: 'c1', output: { temp: 21 } },
  { type: 'tool-output-error', toolCallId: 'c1', errorText: 'failed' },
  { type: 'tool-output-denied', toolCallId: 'c1' },
  { type: 'tool-approval-request', approvalId: 'a1', toolCallId: 'c1' },
  { type: 'tool-approval-response', approvalId: 'a1', approved: true },
  { type: 'source-url', sourceId: 's1', url: 'https://example.com' },
  { type: 'source-document', sourceId: 's2', mediaType: 'text/plain', title: 'doc' },
  { type: 'file', url: 'https://example.com/a.png', mediaType: 'image/png' },
  { type: 'reasoning-file', url: 'https://example.com/r.png', mediaType: 'image/png' },
  { type: 'custom', kind: 'acme.ping' },
  { type: 'reset-step' },
  { type: 'steering-message', id: 'm1', parts: [{ type: 'text', text: 'use Paris, Texas' }] },
  { type: 'message-metadata', messageMetadata: { tokens: 3 } },
  { type: 'error', errorText: 'boom' },
  { type: 'abort', reason: 'user' },
  { type: 'data-weather', id: 'w1', data: { temp: 21 } },
  { type: 'user-message', message: { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] } },
  { type: 'finish-step' },
  { type: 'finish', finishReason: 'stop' },
];

describe('vercelTemporalRelayAdapter', () => {
  it("writes the workflow's chunks as they are and the model's parts as the chunks they map to", async () => {
    const channel = createMockChannel();
    const adapter = vercelTemporalRelayAdapter()(channel, ROUTE_START);

    adapter.write(turnChunk({ type: 'start', messageId: 'msg_1' }, 0));
    adapter.write(modelPart({ type: 'stream-start', warnings: [] }, 1));
    adapter.write(modelPart({ type: 'text-start', id: 't' }, 2));
    adapter.write(modelPart({ type: 'text-delta', id: 't', delta: 'Hel' }, 3));
    adapter.write(modelPart({ type: 'text-delta', id: 't', delta: 'lo' }, 4));
    adapter.write(modelPart({ type: 'text-end', id: 't' }, 5));
    adapter.write(turnChunk({ type: 'finish', finishReason: 'stop' }, 6));
    await expect(adapter.close()).resolves.toEqual({ handoff: ROUTE_START });

    expect(channel.writes).toEqual([
      publish('serial-1', { type: 'start', messageId: 'msg_1' }),
      publish('serial-2', { type: 'start-step' }),
      publish('serial-3', { type: 'text-start', id: 't' }),
      open('serial-4', { type: 'text-delta', id: 't', delta: 'Hel' }),
      patch('serial-4', '/delta', 'lo'),
      ended('serial-4'),
      close('serial-4'),
      publish('serial-5', { type: 'text-end', id: 't' }),
      publish('serial-6', { type: 'finish', finishReason: 'stop' }),
    ]);
  });

  it('writes every other chunk a workflow can publish as it is', async () => {
    const channel = createMockChannel();
    const adapter = vercelTemporalRelayAdapter()(channel, ROUTE_START);

    for (const [offset, chunk] of workflowChunks.entries()) adapter.write(turnChunk(chunk, offset));
    await adapter.flush();

    expect(published(channel)).toEqual(workflowChunks);
  });

  it('writes nothing for a model part that has no chunk', async () => {
    const channel = createMockChannel();
    const adapter = vercelTemporalRelayAdapter()(channel, ROUTE_START);

    adapter.write(modelPart({ type: 'response-metadata', id: 'r1', modelId: 'm' }, 0));
    await adapter.flush();

    expect(channel.writes).toEqual([]);
  });

  it('throws a 400 InvalidArgument the relay does not skip for bytes that are not a model stream part', () => {
    const adapter = vercelTemporalRelayAdapter()(createMockChannel(), ROUTE_START);
    const write = () => {
      adapter.write({ topic: 'model', offset: 0, data: encoder.encode('not json') });
    };

    expect(write).toThrowErrorInfo({ code: ErrorCode.InvalidArgument, statusCode: 400 });
    expect(write).toThrow(expect.not.objectContaining({ type: 'AblyRelayUnsupportedEvent' }));
  });

  it.each([
    [
      'a chunk the adapter has no case for',
      // CAST: a chunk type from an AI SDK release newer than the adapter, which the union does not list.
      turnChunk({ type: 'a-chunk-from-a-later-release' } as unknown as VercelEvent, 0),
      "unable to write event; unknown type 'a-chunk-from-a-later-release'",
    ],
    [
      'a model part with no mapping',
      modelPart({ type: 'file', mediaType: 'image/png', data: 'AAAA' }, 0),
      "unable to write event; no chunk for model stream part type 'file'",
    ],
    [
      'an object with no type',
      // CAST: the relay does not check event data, so a workflow can publish anything.
      turnChunk({ text: 'hi' } as unknown as VercelEvent, 0),
      "unable to write event; unknown type 'undefined'",
    ],
    [
      'a value that is not an object',
      // CAST: as above.
      turnChunk('hi' as unknown as VercelEvent, 0),
      "unable to write event; unknown type 'undefined'",
    ],
    [
      'a type that is a property of every object',
      // CAST: as above.
      turnChunk({ type: 'constructor' } as unknown as VercelEvent, 0),
      "unable to write event; unknown type 'constructor'",
    ],
  ])('marks %s as an event the relay skips, and carries on', async (_, event, message) => {
    const channel = createMockChannel();
    const adapter = vercelTemporalRelayAdapter()(channel, ROUTE_START);

    expect(() => {
      adapter.write(event);
    }).toThrow(
      expect.objectContaining({
        code: ErrorCode.InvalidArgument,
        statusCode: 400,
        message,
        type: 'AblyRelayUnsupportedEvent',
      }),
    );
    adapter.write(turnChunk({ type: 'start', messageId: 'msg_1' }, 1));
    await adapter.flush();

    expect(published(channel)).toEqual([{ type: 'start', messageId: 'msg_1' }]);
  });

  it('carries a stream that a checkpoint cuts on in the same message', async () => {
    const channel = createMockChannel();
    const factory = vercelTemporalRelayAdapter();

    const first = factory(channel, ROUTE_START);
    first.write(modelPart({ type: 'text-start', id: 't' }, 0));
    first.write(modelPart({ type: 'text-delta', id: 't', delta: 'Hel' }, 1));
    const checkpoint = await first.flush();

    expect(checkpoint).toEqual({ handoff: { streams: [{ key: 't', serial: 'serial-2' }] } });

    const second = factory(channel, throughHistory(checkpoint.handoff));
    second.write(modelPart({ type: 'text-delta', id: 't', delta: 'lo' }, 2));
    second.write(modelPart({ type: 'text-end', id: 't' }, 3));
    const closed = await second.close();

    expect(channel.writes.map((w) => [w.kind, w.serial])).toEqual([
      ['publish', 'serial-1'],
      ['open', 'serial-2'],
      ['adopt', 'serial-2'],
      ['patch', 'serial-2'],
      ['update', 'serial-2'],
      ['close', 'serial-2'],
      ['publish', 'serial-3'],
    ]);
    expect(channel.streams[1]?.message.data).toEqual({ type: 'text-delta', id: 't', delta: 'Hello' });
    expect(closed).toEqual({ handoff: ROUTE_START });
  });

  it('carries a stream left open at close on in the same message, through the adapter created from its handoff', async () => {
    const channel = createMockChannel();
    const factory = vercelTemporalRelayAdapter();

    const first = factory(channel, ROUTE_START);
    first.write(modelPart({ type: 'text-delta', id: 't', delta: 'Hel' }, 0));
    const closed = await first.close();

    expect(closed).toEqual({ handoff: { streams: [{ key: 't', serial: 'serial-1' }] } });

    const next = factory(channel, throughHistory(closed.handoff));
    next.write(modelPart({ type: 'text-delta', id: 't', delta: 'lo' }, 1));
    await next.flush();

    expect(channel.streams[1]?.message.data).toEqual({ type: 'text-delta', id: 't', delta: 'Hello' });
  });

  it('opens a new message for a stream whose id a stream cut off before its end used, across a checkpoint', async () => {
    const channel = createMockChannel();
    const factory = vercelTemporalRelayAdapter();

    const first = factory(channel, ROUTE_START);
    first.write(modelPart({ type: 'text-delta', id: '0', delta: 'cut' }, 0));
    const checkpoint = await first.flush();

    const second = factory(channel, throughHistory(checkpoint.handoff));
    second.write(modelPart({ type: 'text-start', id: '0' }, 1));
    second.write(modelPart({ type: 'text-delta', id: '0', delta: 'turn two' }, 2));
    second.write(modelPart({ type: 'text-end', id: '0' }, 3));
    const closed = await second.close();

    expect(channel.writes.filter((w) => w.kind === 'open').map((w) => w.serial)).toEqual(['serial-1', 'serial-3']);
    expect(channel.writes.filter((w) => w.kind === 'patch')).toEqual([]);
    expect(closed).toEqual({ handoff: ROUTE_START });
  });

  it('returns nothing from write, as the relay requires', () => {
    const adapter = vercelTemporalRelayAdapter()(createMockChannel(), ROUTE_START);
    // Typed as the relay calls it: the relay reads what write returns, and fails the activity on a promise.
    const write: (event: RelayEvent<VercelEvent>) => unknown = adapter.write.bind(adapter);

    expect(write(turnChunk(start('msg_1'), 0))).toBeUndefined();
  });

  it('returns a null handoff when no stream is open', async () => {
    const adapter = vercelTemporalRelayAdapter()(createMockChannel(), ROUTE_START);
    adapter.write(turnChunk(start('msg_1'), 0));

    await expect(adapter.flush()).resolves.toEqual({ handoff: ROUTE_START });
  });

  it('writes the events in the order of the calls, none of which waits for the channel', async () => {
    const channel = createMockChannel();
    const adapter = vercelTemporalRelayAdapter()(channel, ROUTE_START);
    const chunks = [start('one'), start('two'), start('three')];
    for (const [offset, chunk] of chunks.entries()) adapter.write(turnChunk(chunk, offset));

    expect(channel.publishCalls).toHaveLength(0);
    await adapter.flush();
    expect(published(channel)).toEqual(chunks);
  });

  it('logs an event it cannot write once, at error', () => {
    const { logger, messages } = recordingLogger(LogLevel.Error);
    const adapter = vercelTemporalRelayAdapter({ logger })(createMockChannel(), ROUTE_START);

    expect(() => {
      // CAST: a chunk type from an AI SDK release newer than the adapter, which the union does not list.
      adapter.write(turnChunk({ type: 'a-chunk-from-a-later-release' } as unknown as VercelEvent, 7));
    }).toThrow();
    expect(messages).toEqual(['RelayAdapter.write(); the event cannot be written']);
  });

  it("throws the channel's error from the next write, and rejects flush and close with it, after the channel refuses a publish", async () => {
    const channel = createMockChannel();
    const refused = new Ably.ErrorInfo('service unavailable', 50003, 503);
    channel.publish.mockRejectedValueOnce(refused);
    const adapter = vercelTemporalRelayAdapter()(channel, ROUTE_START);
    adapter.write(turnChunk(start('msg_1'), 0));
    await nextMacrotask();

    expect(() => {
      adapter.write(turnChunk(start('late'), 1));
    }).toThrow(refused);
    await expect(adapter.flush()).rejects.toBe(refused);
    await expect(adapter.close()).rejects.toBe(refused);
    expect(channel.publish).toHaveBeenCalledTimes(1);
  });

  it('aborts at once: a waiting flush rejects, nothing more is written, and a second abort does nothing', async () => {
    const channel = createMockChannel();
    const adapter = vercelTemporalRelayAdapter()(channel, ROUTE_START);
    adapter.write(turnChunk(start('one'), 0));
    const flushed = adapter.flush();
    adapter.write(turnChunk(start('two'), 1));

    adapter.abort();
    adapter.abort();

    await expect(flushed).rejects.toBeErrorInfoWithCode(ErrorCode.OperationCancelled);
    expect(published(channel)).not.toContainEqual(start('two'));
  });

  it('ignores a write after an abort, and does not throw from abort after the channel stopped it', async () => {
    const channel = createMockChannel();
    channel.publish.mockRejectedValueOnce(new Ably.ErrorInfo('service unavailable', 50003, 503));
    const stopped = vercelTemporalRelayAdapter()(channel, ROUTE_START);
    stopped.write(turnChunk(start('msg_1'), 0));
    await expect(stopped.flush()).rejects.toBeErrorInfoWithCode(50003);

    expect(() => {
      stopped.abort();
    }).not.toThrow();

    const aborted = vercelTemporalRelayAdapter()(createMockChannel(), ROUTE_START);
    aborted.abort();

    expect(() => {
      aborted.write(turnChunk(start('late'), 0));
    }).not.toThrow();
  });

  it('puts its headers on every message it publishes', async () => {
    const channel = createMockChannel();
    const adapter = vercelTemporalRelayAdapter({ headers: { route: 'chat' } })(channel, ROUTE_START);
    adapter.write(turnChunk(start('msg_1'), 0));
    await adapter.flush();

    expect(channel.publishCalls.map((m) => headersOf(m))).toEqual([{ route: 'chat' }]);
  });

  it('throws InvalidArgument for a bad header when the factory is created', () => {
    // CAST: deliberately outside MessageHeaders to exercise the runtime check.
    const headers = { meta: { nested: true } } as unknown as MessageHeaders;

    expect(() => vercelTemporalRelayAdapter({ headers })).toThrowErrorInfoWithCode(ErrorCode.InvalidArgument);
  });

  it('throws InvalidArgument for a handoff no relay adapter returned', () => {
    const factory = vercelTemporalRelayAdapter();

    expect(() => factory(createMockChannel(), { streams: 'nope' })).toThrowErrorInfoWithCode(ErrorCode.InvalidArgument);
  });
});
