import * as Ably from '@ably/pubsub-core';
import { beforeEach, describe, expect, it } from 'vitest';

import {
  type AgentAdapter,
  createAgentAdapter,
  type EventWriter,
  type MessageHeaders,
  type WriterHandoff,
  type WrittenEvent,
} from '../../../src/core/agent/index.js';
import type { EventFormat } from '../../../src/core/format.js';
import { ErrorCode } from '../../../src/errors.js';
import { LogLevel } from '../../../src/logger.js';
import { recordingLogger } from '../../helper/logger.js';
import { createMockChannel, headersOf, type MockChannel } from '../../helper/mock-channel.js';
import { nextMacrotask, rejectionOf } from '../../helper/streams.js';
import {
  abortingAfter,
  asyncIterableOf,
  erroringIterableOf,
  streamOf,
  TEST_MESSAGE_NAME,
  testAdapter,
  type TestEvent,
  testFormat,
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

  describe('send', () => {
    it('publishes one event under its name, with the event as data, and resolves with the serial', async () => {
      await expect(adapter.send(note('x'))).resolves.toEqual({ serial: 'serial-1' });
      expect(channel.writes).toEqual([
        { kind: 'publish', serial: 'serial-1', message: { name: TEST_MESSAGE_NAME, data: note('x') } },
      ]);
    });

    it('resolves with no serial when the adapter publishes nothing', async () => {
      await expect(adapter.send({ type: 'ping' })).resolves.toEqual({ serial: undefined });
      expect(channel.writes).toEqual([]);
    });

    it('rejects an event that appends, publishing nothing', async () => {
      await expect(adapter.send(delta('a'))).rejects.toBeErrorInfo({
        code: ErrorCode.InvalidArgument,
        statusCode: 400,
        message: 'unable to send; the event appends to a stream, which needs a pipe or an event writer',
      });
      expect(channel.writes).toEqual([]);
    });

    it('publishes an event its adapter marks ephemeral under extras.ephemeral', async () => {
      await adapter.send({ type: 'progress', done: 1 });
      expect(channel.publishCalls).toEqual([
        { name: TEST_MESSAGE_NAME, data: { type: 'progress', done: 1 }, extras: { ephemeral: true } },
      ]);
    });

    it('rejects an event of a type it does not know with InvalidArgument, writing nothing', async () => {
      await expect(adapter.send(rogue)).rejects.toBeErrorInfo({
        code: ErrorCode.InvalidArgument,
        statusCode: 400,
        message: "unable to send; unknown type 'not-an-event'",
      });
      expect(channel.writes).toEqual([]);
    });

    it('rejects InsufficientCapability when the channel refuses the publish for a capability reason', async () => {
      channel.publish.mockRejectedValueOnce(new Ably.ErrorInfo('denied', 40160, 401));
      await expect(adapter.send(note('x'))).rejects.toBeErrorInfo({
        code: ErrorCode.InsufficientCapability,
        statusCode: 401,
        cause: { code: 40160 },
      });
    });

    it('rejects WriteFailed for any other publish failure', async () => {
      channel.publish.mockRejectedValueOnce(new Ably.ErrorInfo('boom', 50000, 500));
      await expect(adapter.send(note('x'))).rejects.toBeErrorInfo({
        code: ErrorCode.WriteFailed,
        statusCode: 500,
        cause: { code: 50000 },
      });
    });

    it('rejects InternalError when the ack carries no serial', async () => {
      channel.publish.mockResolvedValueOnce({ serials: [] });
      await expect(adapter.send(note('x'))).rejects.toBeErrorInfoWithCode(ErrorCode.InternalError);
    });

    it('takes the next send after one that failed', async () => {
      channel.publish.mockRejectedValueOnce(new Ably.ErrorInfo('boom', 50000, 500));
      await expect(adapter.send(note('x'))).rejects.toBeErrorInfoWithCode(ErrorCode.WriteFailed);
      await expect(adapter.send(note('y'))).resolves.toEqual({ serial: 'serial-1' });
    });
  });

  describe('headers', () => {
    it('are carried on every message a pipe publishes or opens, and on no patch', async () => {
      const headed = testAdapter(channel, { headers: { turn: 't-1' } });
      await headed.pipe(streamOf(start, delta('a'), delta('b'), end));
      const created = channel.writes.flatMap((w) => (w.kind === 'publish' || w.kind === 'open' ? [w.message] : []));
      expect(created.map((m) => headersOf(m))).toEqual([{ turn: 't-1' }, { turn: 't-1' }, { turn: 't-1' }]);
      expect(channel.streams[0]?.patchCalls.map((m) => headersOf(m))).toEqual([undefined]);
    });

    it("lays the call's headers over the adapter's defaults", async () => {
      const headed = testAdapter(channel, { headers: { tenant: 'default', region: 'eu' } });
      const headers = { tenant: 'call', requestId: 'r1' };
      await headed.send(note('x'), { headers });
      await headed.pipe(streamOf(note('y')), { headers });
      for await (const written of headed.pipeEach(streamOf(note('z')), { headers })) void written;
      const writer = headed.newWriter({ headers });
      writer.write(note('w'));
      await writer.close();
      const adopted = headed.adoptWriter({ streams: [] }, { headers });
      adopted.write(note('v'));
      await adopted.close();
      expect(channel.publishCalls.map((m) => headersOf(m))).toEqual(
        Array.from({ length: 5 }, () => ({ tenant: 'call', region: 'eu', requestId: 'r1' })),
      );
    });

    it("carries the adapter's defaults on a call that passes none", async () => {
      const headed = testAdapter(channel, { headers: { tenant: 'default' } });
      await headed.send(note('x'));
      await headed.pipe(streamOf(note('y')));
      expect(channel.publishCalls.map((m) => headersOf(m))).toEqual([{ tenant: 'default' }, { tenant: 'default' }]);
    });

    it('throws InvalidArgument for a default header Ably would not store', () => {
      expect(() => testAdapter(channel, { headers: badHeaders })).toThrowErrorInfo({
        code: ErrorCode.InvalidArgument,
        statusCode: 400,
        message: "unable to create agent adapter; header 'meta' is not a string, number, boolean or null",
      });
    });

    it('rejects a send with a header Ably would not store, publishing nothing', async () => {
      await expect(adapter.send(note('x'), { headers: badHeaders })).rejects.toBeErrorInfo({
        code: ErrorCode.InvalidArgument,
        statusCode: 400,
        message: "unable to send; header 'meta' is not a string, number, boolean or null",
      });
      expect(channel.writes).toEqual([]);
    });

    it('rejects a pipe with a header Ably would not store before it touches the source', async () => {
      const { iterable, state } = asyncIterableOf<TestEvent>(note('x'));
      await expect(adapter.pipe(iterable, { headers: badHeaders })).rejects.toBeErrorInfo({
        code: ErrorCode.InvalidArgument,
        statusCode: 400,
        message: "unable to pipe; header 'meta' is not a string, number, boolean or null",
      });
      expect(state.returned).toBe(false);
      expect(channel.writes).toEqual([]);
    });

    it('throws from pipeEach for a header Ably would not store, before the loop starts', () => {
      expect(() => adapter.pipeEach(streamOf(note('x')), { headers: badHeaders })).toThrowErrorInfo({
        code: ErrorCode.InvalidArgument,
        message: "unable to pipe; header 'meta' is not a string, number, boolean or null",
      });
    });

    it('throws from newWriter and adoptWriter for a header Ably would not store', () => {
      expect(() => adapter.newWriter({ headers: badHeaders })).toThrowErrorInfo({
        code: ErrorCode.InvalidArgument,
        message: "unable to create writer; header 'meta' is not a string, number, boolean or null",
      });
      expect(() => adapter.adoptWriter({ streams: [] }, { headers: badHeaders })).toThrowErrorInfo({
        code: ErrorCode.InvalidArgument,
        message: "unable to adopt writer; header 'meta' is not a string, number, boolean or null",
      });
    });
  });

  describe('pipe', () => {
    it('writes every event and resolves with the serial of the last publish', async () => {
      await expect(adapter.pipe(streamOf(...textEvents('t1', 'a', 'b')))).resolves.toEqual({
        lastPublishSerial: 'serial-3',
        serial: 'serial-3',
      });
      expect(channel.writes.map((w) => w.kind)).toEqual(['publish', 'open', 'patch', 'update', 'close', 'publish']);
      expect(channel.streams[0]?.message.data).toEqual(delta('ab'));
    });

    it('rejects OperationCancelled when its signal has fired', async () => {
      const controller = new AbortController();
      controller.abort();
      await expect(
        adapter.pipe(streamOf<TestEvent>({ type: 'note', text: 'x' }), { signal: controller.signal }),
      ).rejects.toBeErrorInfoWithCode(ErrorCode.OperationCancelled);
    });

    it('gives each pipe its own key table, so two pipes may use the same key', async () => {
      await adapter.pipe(streamOf(start, delta('Hel')));
      await adapter.pipe(streamOf(delta('lo'), end));
      expect(streamData(channel)).toEqual([delta('Hel'), delta('lo')]);
    });

    it('lets go of a stream its source never ended, publishing no end event', async () => {
      await adapter.pipe(streamOf(delta('Hel')));
      expect(channel.streams[0]?.closed).toBe(true);
      expect(channel.publishCalls).toEqual([]);
    });

    it('flushes and lets go of what it wrote when its signal cuts it off', async () => {
      const controller = new AbortController();
      const source = abortingAfter<TestEvent>(controller, start, delta('Hel'));
      await expect(adapter.pipe(source, { signal: controller.signal })).rejects.toBeErrorInfoWithCode(
        ErrorCode.OperationCancelled,
      );
      expect(channel.streams[0]?.closed).toBe(true);
    });

    it('rejects PipeFailed when its source fails, and the adapter takes the next call', async () => {
      const source = erroringIterableOf<TestEvent>([note('x')], new Error('model call failed'));
      await expect(adapter.pipe(source)).rejects.toBeErrorInfoWithCode(ErrorCode.PipeFailed);
      await expect(adapter.send(note('failed'))).resolves.toEqual({ serial: 'serial-2' });
    });

    it('rejects PipeFailed when a write fails, with the channel’s error as cause, and the adapter takes the next call', async () => {
      channel.publish.mockRejectedValueOnce(new Ably.ErrorInfo('refused', 40160, 401));
      await expect(adapter.pipe(streamOf(note('x')))).rejects.toBeErrorInfo({
        code: ErrorCode.PipeFailed,
        cause: { code: 40160 },
      });
      await expect(adapter.pipe(streamOf(note('y')))).resolves.toEqual({
        lastPublishSerial: 'serial-1',
        serial: 'serial-1',
      });
    });
  });

  describe('pipeEach', () => {
    it('yields each event with the serial of the message it landed on', async () => {
      const written: WrittenEvent<TestEvent>[] = [];
      for await (const each of adapter.pipeEach(streamOf(start, delta('Hel'), delta('lo'), end, { type: 'ping' }))) {
        written.push(each);
      }
      expect(written).toEqual([
        { event: start, serial: 'serial-1' },
        { event: delta('Hel'), serial: 'serial-2' },
        { event: delta('lo'), serial: 'serial-2' },
        { event: end, serial: 'serial-3' },
        { event: { type: 'ping' }, serial: undefined },
      ]);
    });

    it('reads and writes nothing until the loop asks for the first event', async () => {
      const { iterable, state } = asyncIterableOf<TestEvent>(note('x'));
      adapter.pipeEach(iterable);
      await nextMacrotask();
      expect(channel.writes).toEqual([]);
      expect(state.returned).toBe(false);
    });

    it('throws OperationCancelled from the loop when its signal has fired', async () => {
      const controller = new AbortController();
      controller.abort();
      const loop = async (): Promise<void> => {
        for await (const written of adapter.pipeEach(streamOf(note('x')), { signal: controller.signal })) void written;
      };
      await expect(loop()).rejects.toBeErrorInfoWithCode(ErrorCode.OperationCancelled);
    });

    it('lets go of the streams it holds when the loop leaves early', async () => {
      for await (const { event } of adapter.pipeEach(streamOf(start, delta('Hel'), delta('lo'), end))) {
        if (event.type === 'text-delta') break;
      }
      expect(channel.streams[0]?.closed).toBe(true);
      expect(channel.streams[0]?.message.data).toEqual(delta('Hel'));
    });
  });

  describe('newWriter', () => {
    let writer: EventWriter<TestEvent>;

    beforeEach(() => {
      writer = adapter.newWriter();
    });

    it('publishes nothing until the first write', async () => {
      await nextMacrotask();
      expect(channel.writes).toEqual([]);
    });

    it('opens a message at a stream’s first delta, appends the later ones to it, and ends it at the end event', async () => {
      for (const event of [start, delta('Hel'), delta('lo'), end]) writer.write(event);
      await expect(writer.flush()).resolves.toEqual({ serial: 'serial-3', handoff: { streams: [] } });
      expect(channel.writes).toEqual([
        { kind: 'publish', serial: 'serial-1', message: { name: TEST_MESSAGE_NAME, data: start } },
        {
          kind: 'open',
          serial: 'serial-2',
          message: { name: TEST_MESSAGE_NAME, data: delta('Hel'), extras: { ai: { streamState: 'streaming' } } },
        },
        {
          kind: 'patch',
          serial: 'serial-2',
          message: { patches: { data: [{ op: 'append', path: '/delta', data: 'lo' }] } },
        },
        { kind: 'update', serial: 'serial-2', message: { extras: { ai: { streamState: 'complete' } } } },
        { kind: 'close', serial: 'serial-2' },
        { kind: 'publish', serial: 'serial-3', message: { name: TEST_MESSAGE_NAME, data: end } },
      ]);
    });

    it('returns from write before the channel answers, and makes the writes in the order they were handed over', async () => {
      for (const event of [start, delta('Hel'), delta('lo'), end, note('after')]) writer.write(event);
      expect(channel.writes.map((w) => w.kind)).toEqual([]);
      await writer.flush();
      expect(channel.writes.map((w) => w.kind)).toEqual([
        'publish',
        'open',
        'patch',
        'update',
        'close',
        'publish',
        'publish',
      ]);
    });

    it('leaves the serial a flush reports as it was after an event it keeps off the channel', async () => {
      writer.write(note('x'));
      writer.write({ type: 'ping' });
      await expect(writer.flush()).resolves.toEqual({ serial: 'serial-1', handoff: { streams: [] } });
      expect(channel.writes).toHaveLength(1);
    });

    it('throws InvalidArgument at the write for an event of a type it does not know, writing nothing', async () => {
      expect(() => {
        writer.write(rogue);
      }).toThrowErrorInfo({
        code: ErrorCode.InvalidArgument,
        statusCode: 400,
        message: "unable to write event; unknown type 'not-an-event'",
      });
      await writer.flush();
      expect(channel.writes).toEqual([]);
    });

    it('carries on after an event it does not know, and the events around it are written', async () => {
      writer.write(note('before'));
      expect(() => {
        writer.write(rogue);
      }).toThrowErrorInfoWithCode(ErrorCode.InvalidArgument);
      writer.write(note('after'));
      await expect(writer.flush()).resolves.toEqual({ serial: 'serial-2', handoff: { streams: [] } });
    });

    it('stops at a write the channel refuses: the next write throws its error, and flush and close reject with it', async () => {
      const refusal = new Ably.ErrorInfo('refused', 40160, 401);
      channel.publish.mockRejectedValueOnce(refusal);
      writer.write(note('x'));
      writer.write(note('never written'));
      await expect(writer.flush()).rejects.toBe(refusal);
      expect(() => {
        writer.write(note('y'));
      }).toThrow(refusal);
      await expect(writer.close()).rejects.toBe(refusal);
      expect(channel.writes).toEqual([]);
    });

    it('flush resolves with the last serial and the streams left open, and keeps the writer open', async () => {
      writer.write(start);
      writer.write(delta('a'));
      await expect(writer.flush()).resolves.toEqual({
        serial: 'serial-2',
        handoff: { streams: [{ key: 't1', serial: 'serial-2' }] },
      });
      writer.write(delta('b'));
      await writer.flush();
      expect(channel.streams[0]?.message.data).toEqual(delta('ab'));
    });

    it('close lets go of the streams it holds, publishes no end event, and refuses later writes', async () => {
      writer.write(delta('a'));
      await expect(writer.close()).resolves.toEqual({
        serial: 'serial-1',
        handoff: { streams: [{ key: 't1', serial: 'serial-1' }] },
      });
      expect(channel.streams[0]?.closed).toBe(true);
      expect(channel.publishCalls).toEqual([]);
      expect(() => {
        writer.write(delta('b'));
      }).toThrowErrorInfo({ code: ErrorCode.StreamClosed, message: 'unable to write event; the writer is closed' });
    });

    it('abort stops the writer: its streams are aborted, a later write throws StreamClosed, and flush and close reject with OperationCancelled', async () => {
      writer.write(delta('a'));
      await writer.flush();
      writer.abort();
      expect(channel.streams[0]?.aborted).toBe(true);
      expect(() => {
        writer.write(delta('b'));
      }).toThrowErrorInfo({ code: ErrorCode.StreamClosed, message: 'unable to write event; the writer was aborted' });
      await expect(writer.flush()).rejects.toBeErrorInfoWithCode(ErrorCode.OperationCancelled);
      await expect(writer.close()).rejects.toBeErrorInfoWithCode(ErrorCode.OperationCancelled);
    });

    it('abort drops the events not yet written', async () => {
      writer.write(note('x'));
      writer.abort();
      await nextMacrotask();
      expect(channel.writes).toEqual([]);
    });

    it('abort after a close that settled leaves the close with its handoff, and a later write throws', async () => {
      writer.write(delta('a'));
      const closed = await writer.close();
      writer.abort();
      await expect(writer.close()).resolves.toEqual(closed);
      expect(() => {
        writer.write(delta('b'));
      }).toThrowErrorInfoWithCode(ErrorCode.StreamClosed);
    });

    it('await using closes the writer when the block is left', async () => {
      {
        await using scoped = adapter.newWriter();
        scoped.write(delta('a'));
      }
      expect(channel.streams[0]?.closed).toBe(true);
    });

    it('await using throws the error that stopped the writer when the block exits', async () => {
      const refusal = new Ably.ErrorInfo('refused', 40160, 401);
      const leave = async (): Promise<void> => {
        await using scoped = adapter.newWriter();
        scoped.write(delta('a'));
        await scoped.flush();
        channel.publish.mockRejectedValueOnce(refusal);
        scoped.write(note('x'));
      };
      await expect(leave()).rejects.toBe(refusal);
      expect(channel.streams[0]?.closed).toBe(true);
    });

    it('await using lets an error a flush in the block already reported leave the block as it is', async () => {
      const refusal = new Ably.ErrorInfo('refused', 40160, 401);
      channel.publish.mockRejectedValueOnce(refusal);
      let left: unknown;
      try {
        await using scoped = adapter.newWriter();
        scoped.write(note('x'));
        await scoped.flush();
      } catch (error) {
        left = error;
      }
      expect(left).toBe(refusal);
    });

    it('await using throws nothing for a failure the block met and handled', async () => {
      const refusal = new Ably.ErrorInfo('refused', 40160, 401);
      channel.publish.mockRejectedValueOnce(refusal);
      let met: unknown;
      {
        await using scoped = adapter.newWriter();
        scoped.write(note('x'));
        met = await rejectionOf(scoped.flush());
      }
      expect(met).toBe(refusal);
    });

    it('await using does nothing after the writer was aborted', async () => {
      {
        await using scoped = adapter.newWriter();
        scoped.write(delta('a'));
        await scoped.flush();
        scoped.abort();
      }
      expect(channel.streams[0]?.closed).toBe(false);
    });

    it('keeps its own streams beside another writer, so both may use the same key', async () => {
      const other = adapter.newWriter();
      writer.write(delta('a'));
      other.write(delta('x'));
      await Promise.all([writer.flush(), other.flush()]);
      writer.write(delta('b'));
      other.write(delta('y'));
      await Promise.all([writer.close(), other.close()]);
      expect(streamData(channel)).toEqual([delta('ab'), delta('xy')]);
    });
  });

  describe('adoptWriter', () => {
    it('appends to the same message, and ends it, when the next writer adopts the handoff', async () => {
      const writer = adapter.newWriter();
      writer.write(start);
      writer.write(delta('Hel'));
      const { handoff } = await writer.close();

      const next = adapter.adoptWriter(handoff);
      next.write(delta('lo'));
      await expect(next.flush()).resolves.toMatchObject({ serial: 'serial-2' });
      next.write(end);
      await expect(next.close()).resolves.toEqual({ serial: 'serial-3', handoff: { streams: [] } });
      expect(channel.writes.map((w) => [w.kind, w.serial])).toEqual([
        ['publish', 'serial-1'],
        ['open', 'serial-2'],
        ['close', 'serial-2'],
        ['adopt', 'serial-2'],
        ['patch', 'serial-2'],
        ['update', 'serial-2'],
        ['close', 'serial-2'],
        ['publish', 'serial-3'],
      ]);
      expect(channel.streams[1]?.message.data).toEqual(delta('Hello'));
    });

    it('adopts a handoff stored and read back as JSON, through an adapter created afresh', async () => {
      const writer = adapter.newWriter();
      writer.write(delta('Hel'));
      const { handoff } = await writer.close();
      // CAST: JSON.parse returns `any`; the adapter checks the handoff's shape.
      // eslint-disable-next-line unicorn/prefer-structured-clone -- a stored handoff is JSON, which is what the round trip shows
      const stored = JSON.parse(JSON.stringify(handoff)) as WriterHandoff;

      const next = testAdapter(channel).adoptWriter(stored);
      next.write(delta('lo'));
      await next.close();
      expect(channel.streams[1]?.message.data).toEqual(delta('Hello'));
    });

    it('carries on from the last handoff after an abort, which ends no stream', async () => {
      const writer = adapter.newWriter();
      writer.write(delta('Hel'));
      const { handoff } = await writer.flush();
      writer.write(delta('lo'));
      await nextMacrotask();
      writer.abort();
      expect(channel.streams[0]?.closed).toBe(false);

      const next = adapter.adoptWriter(handoff);
      next.write(delta('!'));
      await next.flush();
      expect(channel.streams[1]?.message.data).toEqual(delta('Hello!'));
    });

    it('opens a new message for a later delta when the next writer is opened without the handoff', async () => {
      const writer = adapter.newWriter();
      writer.write(delta('Hel'));
      await writer.close();
      const next = adapter.newWriter();
      next.write(delta('lo'));
      next.write(end);
      await expect(next.close()).resolves.toEqual({ serial: 'serial-3', handoff: { streams: [] } });
      expect(streamData(channel)).toEqual([delta('Hel'), delta('lo')]);
    });

    it('returns the writer newWriter does for an empty handoff', async () => {
      const writer = adapter.adoptWriter({ streams: [] });
      writer.write(note('x'));
      await expect(writer.close()).resolves.toEqual({ serial: 'serial-1', handoff: { streams: [] } });
    });

    it('throws InvalidArgument for a handoff no writer gave out', () => {
      // CAST: deliberately not a WriterHandoff, to exercise the runtime check.
      const noStreams = {} as unknown as Parameters<typeof adapter.adoptWriter>[0];
      expect(() => adapter.adoptWriter(noStreams)).toThrowErrorInfo({
        code: ErrorCode.InvalidArgument,
        message: 'unable to adopt writer; the handoff has no streams array',
      });
    });
  });

  describe('logging', () => {
    it('logs each call at trace under the method that was called', async () => {
      const { logger, messages } = recordingLogger(LogLevel.Trace);
      const logged = testAdapter(channel, { logger });
      await logged.send(note('x'));
      await logged.pipe(streamOf<TestEvent>());
      for await (const written of logged.pipeEach(streamOf<TestEvent>())) void written;
      const writer = logged.newWriter();
      writer.write(note('y'));
      await writer.flush();
      await writer.close();
      writer.abort();
      logged.adoptWriter({ streams: [] });
      expect(messages.filter((message) => /^(AgentAdapter|EventWriter)\.\w+\(\);$/.test(message))).toEqual([
        'AgentAdapter.send();',
        'AgentAdapter.pipe();',
        'EventWriter.closeAborting();',
        'AgentAdapter.pipeEach();',
        'EventWriter.closeAborting();',
        'AgentAdapter.newWriter();',
        'EventWriter.write();',
        'EventWriter.flush();',
        'EventWriter.close();',
        'EventWriter.abort();',
        'AgentAdapter.adoptWriter();',
      ]);
    });
  });
});

describe('createAgentAdapter', () => {
  it('writes each event as the format’s code says, under the format’s name', async () => {
    const channel = createMockChannel();
    const adapter = createAgentAdapter(channel, { ...testFormat, name: 'my-events' });

    await adapter.send(note('hi'));
    await adapter.pipe(streamOf(...textEvents('a', 'Hel', 'lo')));

    expect(channel.writes.map((w) => w.kind)).toEqual([
      'publish',
      'publish',
      'open',
      'patch',
      'update',
      'close',
      'publish',
    ]);
    expect(channel.writes.flatMap((w) => (w.kind === 'publish' || w.kind === 'open' ? [w.message.name] : []))).toEqual(
      Array.from({ length: 4 }, () => 'my-events'),
    );
  });

  it('refuses an event the format’s code has no case for', async () => {
    const adapter = createAgentAdapter(createMockChannel(), testFormat);

    await expect(adapter.send(rogue)).rejects.toBeErrorInfo({
      code: ErrorCode.InvalidArgument,
      message: "unable to send; unknown type 'not-an-event'",
    });
  });

  it.each([
    ['no name', { name: '', write: testFormat.write }, 'unable to create agent adapter; the format needs a name'],
    [
      'no write function',
      { name: TEST_MESSAGE_NAME },
      'unable to create agent adapter; the format needs a write function',
    ],
  ])('throws InvalidArgument for a format with %s', (_, format, message) => {
    // CAST: deliberately outside EventFormat to exercise the runtime check.
    expect(() => createAgentAdapter(createMockChannel(), format as unknown as EventFormat<TestEvent>)).toThrowErrorInfo(
      {
        code: ErrorCode.InvalidArgument,
        message,
      },
    );
  });
});
