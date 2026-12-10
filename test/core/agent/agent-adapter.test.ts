import * as Ably from '@ably/pubsub-core';
import { beforeEach, describe, expect, it } from 'vitest';

import type { AgentAdapter, MessageHeaders } from '../../../src/core/agent/index.js';
import { ErrorCode } from '../../../src/errors.js';
import { LogLevel } from '../../../src/logger.js';
import { recordingLogger } from '../../helper/logger.js';
import { createMockChannel, headersOf, type MockChannel } from '../../helper/mock-channel.js';
import { nextMacrotask } from '../../helper/streams.js';
import {
  abortingAfter,
  erroringIterableOf,
  streamOf,
  TEST_MESSAGE_NAME,
  testAdapter,
  type TestEvent,
  textEvents,
} from '../../helper/test-events.js';

/** A headers map the type would refuse, for the runtime check a cast or a JavaScript caller reaches. */
// CAST: deliberately outside MessageHeaders to exercise the runtime check.
const badHeaders = { ok: 'x', meta: { nested: true } } as unknown as MessageHeaders;

// CAST: an event outside the union, which the test adapter does not know.
const rogue = { type: 'not-an-event' } as unknown as TestEvent;
const start: TestEvent = { type: 'text-start', id: 't1' };
const delta = (text: string): TestEvent => ({ type: 'text-delta', id: 't1', delta: text });
const end: TestEvent = { type: 'text-end', id: 't1' };
const note = (text: string): TestEvent => ({ type: 'note', text });

/**
 * The message each stream the mock channel opened or adopted holds, as its data.
 * @param channel - The mock channel.
 * @returns The data, in the order the streams were opened or adopted.
 */
const streamData = (channel: MockChannel): unknown[] =>
  // CAST: Ably types `data` as `any`; the test compares it as a value.
  channel.streams.map((s) => s.message.data as unknown);

describe('an agent adapter', () => {
  let channel: MockChannel;
  let adapter: AgentAdapter<TestEvent>;

  beforeEach(() => {
    channel = createMockChannel();
    adapter = testAdapter(channel);
  });

  it('publishes nothing when it is created', async () => {
    await nextMacrotask();
    expect(channel.writes).toEqual([]);
  });

  describe('write', () => {
    it('publishes an event that travels whole under its name, with the event as data, and resolves with the serial', async () => {
      await expect(adapter.write(note('x'))).resolves.toBe('serial-1');
      expect(channel.writes).toEqual([
        { kind: 'publish', serial: 'serial-1', message: { name: TEST_MESSAGE_NAME, data: note('x') } },
      ]);
    });

    it('opens a message at a stream’s first delta, appends the later ones to it, and ends it at the end event', async () => {
      const serials = [];
      for (const event of [start, delta('Hel'), delta('lo'), end]) serials.push(await adapter.write(event));
      expect(serials).toEqual(['serial-1', 'serial-2', 'serial-2', 'serial-3']);
      expect(channel.writes).toEqual([
        { kind: 'publish', serial: 'serial-1', message: { name: TEST_MESSAGE_NAME, data: start } },
        { kind: 'open', serial: 'serial-2', message: { name: TEST_MESSAGE_NAME, data: delta('Hel') } },
        {
          kind: 'patch',
          serial: 'serial-2',
          message: { patches: { data: [{ op: 'append', path: '/delta', data: 'lo' }] } },
        },
        { kind: 'close', serial: 'serial-2' },
        { kind: 'publish', serial: 'serial-3', message: { name: TEST_MESSAGE_NAME, data: end } },
      ]);
    });

    it('publishes an event its adapter marks ephemeral under extras.ephemeral', async () => {
      await adapter.write({ type: 'progress', done: 1 });
      expect(channel.publishCalls).toEqual([
        { name: TEST_MESSAGE_NAME, data: { type: 'progress', done: 1 }, extras: { ephemeral: true } },
      ]);
    });

    it('resolves with no serial for an event the adapter keeps off the channel, writing nothing', async () => {
      await expect(adapter.write({ type: 'ping' })).resolves.toBeUndefined();
      expect(channel.writes).toEqual([]);
    });

    it('leaves the serial a flush reports as it was after an event it keeps off the channel', async () => {
      await adapter.write(note('x'));
      await adapter.write({ type: 'ping' });
      await expect(adapter.flush()).resolves.toEqual({ serial: 'serial-1', handoff: { streams: [] } });
    });

    it('rejects an event it keeps off the channel as it does any write, once closed, aborted or stopped', async () => {
      const closed = testAdapter(channel);
      await closed.close();
      await expect(closed.write({ type: 'ping' })).rejects.toBeErrorInfoWithCode(ErrorCode.StreamClosed);

      const aborted = testAdapter(channel);
      aborted.abort();
      await expect(aborted.write({ type: 'ping' })).rejects.toBeErrorInfoWithCode(ErrorCode.OperationCancelled);

      const refusal = new Ably.ErrorInfo('refused', 40160, 401);
      channel.publish.mockRejectedValueOnce(refusal);
      const stopped = testAdapter(channel);
      await expect(stopped.write(note('x'))).rejects.toBe(refusal);
      await expect(stopped.write({ type: 'ping' })).rejects.toBe(refusal);
    });

    it('makes the writes in the order they were called when none is awaited', async () => {
      const writes = [start, delta('Hel'), delta('lo'), end, note('after')].map(async (event) => adapter.write(event));
      await expect(Promise.all(writes)).resolves.toEqual(['serial-1', 'serial-2', 'serial-2', 'serial-3', 'serial-4']);
      expect(channel.writes.map((w) => w.kind)).toEqual(['publish', 'open', 'patch', 'close', 'publish', 'publish']);
    });

    it('rejects an event of a type it does not know with InvalidArgument, writing nothing', async () => {
      await expect(adapter.write(rogue)).rejects.toBeErrorInfo({
        code: ErrorCode.InvalidArgument,
        statusCode: 400,
        message: "unable to write event; unknown type 'not-an-event'",
      });
      expect(channel.writes).toEqual([]);
    });

    it('carries on after an event it does not know, and the events around it are written', async () => {
      await adapter.write(note('before'));
      await expect(adapter.write(rogue)).rejects.toBeErrorInfoWithCode(ErrorCode.InvalidArgument);
      await expect(adapter.write(note('after'))).resolves.toBe('serial-2');
      await expect(adapter.flush()).resolves.toEqual({ serial: 'serial-2', handoff: { streams: [] } });
    });
  });

  describe('headers', () => {
    it('are carried on every message the adapter publishes or opens, and on no patch', async () => {
      const headed = testAdapter(channel, { headers: { turn: 't-1' } });
      for (const event of [start, delta('a'), delta('b'), end]) await headed.write(event);
      const created = channel.writes.flatMap((w) => (w.kind === 'publish' || w.kind === 'open' ? [w.message] : []));
      expect(created.map((m) => headersOf(m))).toEqual([{ turn: 't-1' }, { turn: 't-1' }, { turn: 't-1' }]);
      expect(channel.streams[0]?.patchCalls.map((m) => headersOf(m))).toEqual([undefined]);
    });

    it('are refused with InvalidArgument when the adapter is created, for a value Ably would not store', () => {
      expect(() => testAdapter(channel, { headers: badHeaders })).toThrowErrorInfo({
        code: ErrorCode.InvalidArgument,
        statusCode: 400,
        message: "unable to create agent adapter; header 'meta' is not a string, number, boolean or null",
      });
    });
  });

  describe('pipe', () => {
    it('writes every event and resolves with the serial of the last publish', async () => {
      await expect(adapter.pipe(streamOf(...textEvents('t1', 'a', 'b')))).resolves.toEqual({
        lastPublishSerial: 'serial-3',
        serial: 'serial-3',
      });
      expect(channel.writes.map((w) => w.kind)).toEqual(['publish', 'open', 'patch', 'close', 'publish']);
      expect(channel.streams[0]?.message.data).toEqual(delta('ab'));
    });

    it('closes the adapter, so a later write rejects with StreamClosed', async () => {
      await adapter.pipe(streamOf(note('x')));
      await expect(adapter.write(note('y'))).rejects.toBeErrorInfoWithCode(ErrorCode.StreamClosed);
      expect(channel.publishCalls).toHaveLength(1);
    });

    it('leaves the handoff of a stream its source never ended to close', async () => {
      await adapter.pipe(streamOf(start, delta('Hel')));
      await expect(adapter.close()).resolves.toEqual({
        serial: 'serial-2',
        handoff: { streams: [{ key: 't1', serial: 'serial-2' }] },
      });
    });

    it('is closed by a cancelled pipe, whose close gives the handoff of the stream it cut off', async () => {
      const controller = new AbortController();
      const source = abortingAfter<TestEvent>(controller, start, delta('Hel'));
      await expect(adapter.pipe(source, { signal: controller.signal })).rejects.toBeErrorInfoWithCode(
        ErrorCode.OperationCancelled,
      );
      await expect(adapter.close()).resolves.toEqual({
        serial: 'serial-2',
        handoff: { streams: [{ key: 't1', serial: 'serial-2' }] },
      });
      await expect(adapter.write(delta('lo'))).rejects.toBeErrorInfoWithCode(ErrorCode.StreamClosed);
    });

    it('is closed by a pipe whose source fails, so a later write rejects with StreamClosed', async () => {
      const source = erroringIterableOf<TestEvent>([note('x')], new Error('model call failed'));
      await expect(adapter.pipe(source)).rejects.toBeErrorInfoWithCode(ErrorCode.PipeFailed);
      await expect(adapter.write(note('y'))).rejects.toBeErrorInfoWithCode(ErrorCode.StreamClosed);
      expect(channel.publishCalls).toHaveLength(1);
    });

    it('carries on from the events written before it, in the same streams', async () => {
      await adapter.write(start);
      await adapter.write(delta('Hel'));
      await adapter.pipe(streamOf(delta('lo'), end));
      expect(channel.streams).toHaveLength(1);
      expect(channel.streams[0]?.message.data).toEqual(delta('Hello'));
    });

    it('rejects OperationCancelled when its signal has fired', async () => {
      const controller = new AbortController();
      controller.abort();
      await expect(adapter.pipe(streamOf(note('x')), { signal: controller.signal })).rejects.toBeErrorInfoWithCode(
        ErrorCode.OperationCancelled,
      );
    });
  });

  describe('flush, close and abort', () => {
    it('flush resolves with the last serial and the streams left open, and keeps the adapter open', async () => {
      await adapter.write(start);
      await adapter.write(delta('a'));
      await expect(adapter.flush()).resolves.toEqual({
        serial: 'serial-2',
        handoff: { streams: [{ key: 't1', serial: 'serial-2' }] },
      });
      await expect(adapter.write(delta('b'))).resolves.toBe('serial-2');
    });

    it('close lets go of the streams it holds, publishes no end event, and refuses later writes', async () => {
      await adapter.write(delta('a'));
      await expect(adapter.close()).resolves.toEqual({
        serial: 'serial-1',
        handoff: { streams: [{ key: 't1', serial: 'serial-1' }] },
      });
      expect(channel.streams[0]?.closed).toBe(true);
      expect(channel.publishCalls).toEqual([]);
      await expect(adapter.write(delta('b'))).rejects.toBeErrorInfoWithCode(ErrorCode.StreamClosed);
    });

    it('abort stops the adapter: its streams are aborted, and later calls reject with OperationCancelled', async () => {
      await adapter.write(delta('a'));
      adapter.abort();
      expect(channel.streams[0]?.aborted).toBe(true);
      await expect(adapter.write(delta('b'))).rejects.toBeErrorInfoWithCode(ErrorCode.OperationCancelled);
      await expect(adapter.flush()).rejects.toBeErrorInfoWithCode(ErrorCode.OperationCancelled);
      await expect(adapter.close()).rejects.toBeErrorInfoWithCode(ErrorCode.OperationCancelled);
    });

    it('abort after a close that settled leaves the close with its handoff, and rejects a later write', async () => {
      await adapter.write(delta('a'));
      const closed = await adapter.close();
      adapter.abort();
      await expect(adapter.close()).resolves.toEqual(closed);
      await expect(adapter.write(delta('b'))).rejects.toBeErrorInfoWithCode(ErrorCode.OperationCancelled);
    });

    it('await using closes the adapter when the block is left', async () => {
      const leave = async (): Promise<void> => {
        await using scoped = testAdapter(channel);
        await scoped.write(delta('a'));
      };
      await leave();
      expect(channel.streams[0]?.closed).toBe(true);
    });

    it('await using lets the error of the write that stopped the adapter leave the block as it is', async () => {
      const refusal = new Ably.ErrorInfo('refused', 40160, 401);
      const leave = async (): Promise<void> => {
        await using scoped = testAdapter(channel);
        await scoped.write(delta('a'));
        channel.publish.mockRejectedValueOnce(refusal);
        await scoped.write(note('x'));
      };
      await expect(leave()).rejects.toBe(refusal);
      expect(channel.streams[0]?.closed).toBe(true);
    });
  });

  describe('carrying a stream on in another adapter', () => {
    it('appends to the same message, and ends it, when the next adapter is created with the handoff', async () => {
      await adapter.write(start);
      await adapter.write(delta('Hel'));
      const { handoff } = await adapter.close();

      const next = testAdapter(channel, { handoff });
      await expect(next.write(delta('lo'))).resolves.toBe('serial-2');
      await next.write(end);
      await expect(next.close()).resolves.toEqual({ serial: 'serial-3', handoff: { streams: [] } });
      expect(channel.writes.map((w) => [w.kind, w.serial])).toEqual([
        ['publish', 'serial-1'],
        ['open', 'serial-2'],
        ['close', 'serial-2'],
        ['adopt', 'serial-2'],
        ['patch', 'serial-2'],
        ['close', 'serial-2'],
        ['publish', 'serial-3'],
      ]);
      expect(channel.streams[1]?.message.data).toEqual(delta('Hello'));
    });

    it('carries on from the last handoff after an abort, which ends no stream', async () => {
      await adapter.write(delta('Hel'));
      const { handoff } = await adapter.flush();
      await adapter.write(delta('lo'));
      adapter.abort();
      expect(channel.streams[0]?.closed).toBe(false);

      const next = testAdapter(channel, { handoff });
      await next.write(delta('!'));
      expect(channel.streams[1]?.message.data).toEqual(delta('Hello!'));
    });

    it('opens a new message for a later delta when the next adapter is created without the handoff', async () => {
      await adapter.write(delta('Hel'));
      await adapter.close();
      const next = testAdapter(channel);
      await expect(next.write(delta('lo'))).resolves.toBe('serial-2');
      await expect(next.write(end)).resolves.toBe('serial-3');
      expect(streamData(channel)).toEqual([delta('Hel'), delta('lo')]);
    });
  });

  describe('beside another adapter on the same channel', () => {
    it('keeps its own streams, so both may use the same key', async () => {
      const other = testAdapter(channel);
      await adapter.write(delta('a'));
      await other.write(delta('x'));
      await adapter.write(delta('b'));
      await other.write(delta('y'));
      expect(streamData(channel)).toEqual([delta('ab'), delta('xy')]);
    });
  });

  describe('logging', () => {
    it('logs each call at trace under the adapter method that was called', async () => {
      const { logger, messages } = recordingLogger(LogLevel.Trace);
      const logged = testAdapter(channel, { logger });
      await logged.write(note('x'));
      await logged.flush();
      await logged.pipe(streamOf<TestEvent>());
      await logged.close();
      logged.abort();
      expect(messages.filter((message) => /^AgentAdapter\.\w+\(\);$/.test(message))).toEqual([
        'AgentAdapter.write();',
        'AgentAdapter.flush();',
        'AgentAdapter.pipe();',
        'AgentAdapter.close();',
        'AgentAdapter.close();',
        'AgentAdapter.abort();',
      ]);
    });
  });
});
