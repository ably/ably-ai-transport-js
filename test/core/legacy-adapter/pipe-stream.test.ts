import * as Ably from '@ably/pubsub-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Codec } from '../../../src/core/codec/index.js';
import { createCodecSink } from '../../../src/core/legacy-adapter/codec-sink.js';
import { createEventWriter, type WrittenEvent } from '../../../src/core/legacy-adapter/event-writer.js';
import type { MessageHeaders } from '../../../src/core/legacy-adapter/headers.js';
import {
  pipeEach as pipeEachDriver,
  type PipeResult,
  type PipeSource,
  pipeStream as pipeStreamDriver,
} from '../../../src/core/legacy-adapter/pipe-stream.js';
import type { PipeWriter } from '../../../src/core/legacy-adapter/pipe-writer.js';
import { createPipeWriter } from '../../../src/core/legacy-adapter/pipe-writer.js';
import { ErrorCode } from '../../../src/errors.js';
import { type Logger, LogLevel, makeLogger } from '../../../src/logger.js';
import { createMockChannel, type MockChannel } from '../../helper/legacy-mock-channel.js';
import {
  asyncIterableOf,
  createTestCodec,
  erroringIterableOf,
  neverEndingStream,
  neverSettles,
  streamOf,
  type TestEvent,
  textEvents,
} from '../../helper/legacy-test-codec.js';
import { createSplitCodec, type SplitEvent } from '../../helper/split-codec.js';
import { flushMicrotasks } from '../../helper/streams.js';

/** What a test gives a pipe: the driver's options, and the headers of the event writer the pipe is handed. */
interface PipeTestOptions {
  signal?: AbortSignal;
  headers?: MessageHeaders;
  logger?: Logger;
}

/**
 * Run `pipeStream` through an event writer opened over `writer`, as the
 * adapter composes them for a `pipe` call.
 * @param source - The events to pipe.
 * @param codec - The event writer's codec.
 * @param writer - The pipe writer the event writer holds.
 * @param options - The signal, the event writer's headers and the logger.
 * @returns What the pipe resolves with.
 */
const pipeStream = async <E>(
  source: PipeSource<E>,
  codec: Codec<E>,
  writer: PipeWriter,
  options: PipeTestOptions = {},
): Promise<PipeResult> => {
  const { signal, headers, logger } = options;
  return pipeStreamDriver(source, createEventWriter(createCodecSink(codec, writer, headers)), { signal, logger });
};

/**
 * Run `pipeEach` through an event writer opened over `writer`, as the adapter
 * composes them for a `pipeEach` call.
 * @param source - The events to pipe.
 * @param codec - The event writer's codec.
 * @param writer - The pipe writer the event writer holds.
 * @param options - The signal, the event writer's headers and the logger.
 * @returns The pipe's loop.
 */
const pipeEach = <E>(
  source: PipeSource<E>,
  codec: Codec<E>,
  writer: PipeWriter,
  options: PipeTestOptions = {},
): AsyncGenerator<WrittenEvent<E>, void, undefined> => {
  const { signal, headers, logger } = options;
  return pipeEachDriver(source, createEventWriter(createCodecSink(codec, writer, headers)), { signal, logger });
};

/**
 * The `extras.headers` a recorded message carries.
 * @param message - A message the mock channel recorded.
 * @returns Its `extras.headers`, or `undefined` when it has none.
 */
const headersOf = (message: Ably.Message): unknown =>
  // CAST: Ably types `extras` as `any`; the test reads one key off it.
  (message.extras as { headers?: unknown } | undefined)?.headers;

/**
 * The value a promise rejects with.
 * @param promise - A promise expected to reject.
 * @returns Its rejection.
 */
const rejectionOf = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected a rejection');
};

/**
 * A source that yields `events`, then fires `controller` and never settles, so
 * a pipe reads everything before the cancel reaches it.
 * @param controller - The controller to abort once the events are read.
 * @param events - The events to yield first.
 * @returns The source.
 */
const abortingAfter = <E>(controller: AbortController, ...events: E[]): AsyncIterable<E> => {
  let seen = 0;
  return {
    [Symbol.asyncIterator]: () => ({
      next: async () => {
        if (seen < events.length) {
          const value = events[seen];
          seen += 1;
          // CAST: the index is bounded by the length check above.
          return { done: false, value: value as E };
        }
        controller.abort();
        return neverSettles();
      },
    }),
  };
};

describe('pipeStream', () => {
  let channel: MockChannel;
  let writer: PipeWriter;
  let codec: Codec<TestEvent>;

  beforeEach(() => {
    channel = createMockChannel();
    writer = createPipeWriter(channel);
    codec = createTestCodec();
  });

  describe('complete', () => {
    it('writes one operation per event and resolves with the serial of the last publish', async () => {
      const result = await pipeStream(
        streamOf<TestEvent>(...textEvents('m1', 'Hello', ' world'), { type: 'note', text: 'done' }),
        codec,
        writer,
      );
      // The start, the message the first delta opens, the end and the note are
      // publishes; only the second delta is an append.
      expect(result).toEqual({ lastPublishSerial: 'serial-4', serial: 'serial-4' });
      // The deltas' writes carry the adapter's stream marker and the end
      // names the message it ends; the start and the note carry neither.
      expect(channel.publishCalls.map((m) => m.extras as unknown)).toEqual([
        { ai: { codec: 'test-codec', type: 'text-start', fields: { id: 'm1' } } },
        { ai: { codec: 'test-codec', type: 'text-delta', stream: true, fields: { id: 'm1' } } },
        { ai: { codec: 'test-codec', type: 'text-end', ends: 'serial-2', fields: { id: 'm1' } } },
        { ai: { codec: 'test-codec', type: 'note' } },
      ]);
      expect(channel.appendCalls).toEqual([
        {
          serial: 'serial-2',
          name: 'ai',
          data: ' world',
          extras: { ai: { codec: 'test-codec', type: 'text-delta', stream: true, fields: { id: 'm1' } } },
        },
      ]);
    });

    it('resolves with the serial of the last publish when a later event lands on an earlier message', async () => {
      const result = await pipeStream(
        streamOf<TestEvent>(
          { type: 'text-start', id: 'm1' },
          { type: 'text-delta', id: 'm1', delta: 'a' },
          { type: 'note', text: 'aside' },
          { type: 'text-delta', id: 'm1', delta: 'b' },
        ),
        codec,
        writer,
      );
      // The last event is an append to the message the first delta opened;
      // the last publish is the note.
      expect(result).toEqual({ lastPublishSerial: 'serial-3', serial: 'serial-3' });
      expect(channel.appendCalls).toMatchObject([{ serial: 'serial-2', data: 'b' }]);
    });

    it('writes every message an event encodes to, in order, and resolves with the last serial', async () => {
      const result = await pipeStream(
        streamOf<SplitEvent>({ type: 'both', a: 'x', b: 'y' }),
        createSplitCodec(),
        writer,
      );
      expect(result).toEqual({ lastPublishSerial: 'serial-2', serial: 'serial-2' });
      expect(channel.publishCalls.map((m) => m.data as unknown)).toEqual(['x', 'y']);
    });

    it('skips an event the codec publishes nothing for', async () => {
      const result = await pipeStream(streamOf<TestEvent>({ type: 'ping' }, { type: 'ping' }), codec, writer);
      expect(result).toEqual({ lastPublishSerial: undefined, serial: undefined });
      expect(channel.publishCalls).toHaveLength(0);
    });

    it('reads an async iterable', async () => {
      const { iterable } = asyncIterableOf<TestEvent>({ type: 'note', text: 'a' }, { type: 'note', text: 'b' });
      const result = await pipeStream(iterable, codec, writer);
      expect(result.lastPublishSerial).toBe('serial-2');
    });

    it('releases a stream reader so the source can be read again', async () => {
      const source = streamOf<TestEvent>({ type: 'note', text: 'a' });
      await pipeStream(source, codec, writer);
      expect(source.locked).toBe(false);
    });

    it('repairs a stream the source never ended when the pipe ends', async () => {
      channel.appendMessage.mockRejectedValueOnce(new Error('network'));
      const result = await pipeStream(
        streamOf<TestEvent>(
          { type: 'text-start', id: 'm1' },
          { type: 'text-delta', id: 'm1', delta: 'kept' },
          { type: 'text-delta', id: 'm1', delta: ' lost' },
        ),
        codec,
        writer,
      );
      expect(result).toEqual({ lastPublishSerial: 'serial-2', serial: 'serial-2' });
      expect(channel.updateCalls).toEqual([
        {
          serial: 'serial-2',
          name: 'ai',
          data: 'kept lost',
          extras: { ai: { codec: 'test-codec', type: 'text-delta', stream: true, fields: { id: 'm1' } } },
        },
      ]);
    });
  });

  describe('cancelled', () => {
    it('stops reading when the signal fires and rejects OperationCancelled', async () => {
      const controller = new AbortController();
      const source = neverEndingStream<TestEvent>();
      const pending = pipeStream(source, codec, writer, { signal: controller.signal });
      controller.abort();
      await expect(pending).rejects.toBeErrorInfo({
        code: ErrorCode.OperationCancelled,
        statusCode: 400,
        message: 'unable to pipe; cancelled by signal',
      });
      expect(source.locked).toBe(false);
    });

    it('rejects OperationCancelled at once for an already-aborted signal, writing nothing', async () => {
      const controller = new AbortController();
      controller.abort();
      await expect(
        pipeStream(streamOf<TestEvent>({ type: 'note', text: 'a' }), codec, writer, { signal: controller.signal }),
      ).rejects.toBeErrorInfoWithCode(ErrorCode.OperationCancelled);
      expect(channel.publishCalls).toHaveLength(0);
    });

    it('returns the iterator of an async iterable it stops reading', async () => {
      const controller = new AbortController();
      const { iterable, state } = asyncIterableOf<TestEvent>({ type: 'note', text: 'a' });
      const pending = pipeStream({ [Symbol.asyncIterator]: () => neverYielding(iterable, state) }, codec, writer, {
        signal: controller.signal,
      });
      controller.abort();
      await expect(pending).rejects.toBeErrorInfoWithCode(ErrorCode.OperationCancelled);
      expect(state.returned).toBe(true);
    });

    it('logs and swallows a source whose return() rejects on cancel', async () => {
      const logHandler = vi.fn();
      const logger = makeLogger({ logLevel: LogLevel.Warn, logHandler });
      const controller = new AbortController();
      const state = { returned: false };
      const pending = pipeStream({ [Symbol.asyncIterator]: () => returnRejecting<TestEvent>(state) }, codec, writer, {
        signal: controller.signal,
        logger,
      });
      controller.abort();
      await expect(pending).rejects.toBeErrorInfoWithCode(ErrorCode.OperationCancelled);
      expect(state.returned).toBe(true);
      // The rejected return() settles after the pipe does.
      await flushMicrotasks();
      expect(logHandler).toHaveBeenCalledTimes(1);
      expect(logHandler).toHaveBeenCalledWith(
        expect.stringContaining('source return() failed'),
        LogLevel.Warn,
        expect.objectContaining({ error: 'teardown failed' }),
      );
    });

    it('logs and swallows a source whose return() throws on cancel', async () => {
      const logHandler = vi.fn();
      const logger = makeLogger({ logLevel: LogLevel.Warn, logHandler });
      const controller = new AbortController();
      const state = { returned: false };
      const pending = pipeStream({ [Symbol.asyncIterator]: () => returnThrowing<TestEvent>(state) }, codec, writer, {
        signal: controller.signal,
        logger,
      });
      controller.abort();
      await expect(pending).rejects.toBeErrorInfoWithCode(ErrorCode.OperationCancelled);
      expect(state.returned).toBe(true);
      expect(logHandler).toHaveBeenCalledTimes(1);
      expect(logHandler).toHaveBeenCalledWith(
        expect.stringContaining('source return() failed'),
        LogLevel.Warn,
        expect.objectContaining({ error: 'teardown failed' }),
      );
    });

    it('writes nothing more after the cancel', async () => {
      const controller = new AbortController();
      const source = abortingAfter<TestEvent>(controller, { type: 'note', text: 'first' });
      await expect(pipeStream(source, codec, writer, { signal: controller.signal })).rejects.toBeErrorInfoWithCode(
        ErrorCode.OperationCancelled,
      );
      expect(channel.publishCalls).toHaveLength(1);
    });

    it('flushes and repairs what it wrote before rejecting on cancel', async () => {
      channel.appendMessage.mockRejectedValueOnce(new Error('network'));
      const controller = new AbortController();
      const source = abortingAfter<TestEvent>(controller, ...textEvents('m1', 'a', 'b').slice(0, 3));
      await expect(pipeStream(source, codec, writer, { signal: controller.signal })).rejects.toBeErrorInfoWithCode(
        ErrorCode.OperationCancelled,
      );
      // The second delta's append failed; the cancel still repairs the stream.
      expect(channel.updateCalls).toEqual([
        {
          serial: 'serial-2',
          name: 'ai',
          data: 'ab',
          extras: { ai: { codec: 'test-codec', type: 'text-delta', stream: true, fields: { id: 'm1' } } },
        },
      ]);
    });

    it('rejects PipeFailed when the repair after a cancel fails', async () => {
      channel.appendMessage.mockRejectedValueOnce(new Error('network'));
      channel.updateMessage.mockRejectedValueOnce(new Ably.ErrorInfo('still down', 50000, 500));
      const controller = new AbortController();
      const source = abortingAfter<TestEvent>(controller, ...textEvents('m1', 'a', 'b').slice(0, 3));
      // The caller knows it cancelled; what it does not know is that the
      // channel is missing text, so the repair failure is the rejection.
      await expect(pipeStream(source, codec, writer, { signal: controller.signal })).rejects.toBeErrorInfo({
        code: ErrorCode.PipeFailed,
        message: 'unable to pipe; repair failed: unable to repair stream; 1 of 1 repairs failed',
        cause: { code: ErrorCode.StreamedMessageFinalizeFailed },
      });
    });
  });

  describe('headers', () => {
    // The test codec's rows write their event fields under extras.ai.fields
    // and no Ably headers, so extras.headers carries the call's alone.
    const expected = { requestId: 'r1' };

    it("carries the call's headers on the opener, the appends and the closer", async () => {
      await pipeStream(streamOf<TestEvent>(...textEvents('m1', 'a', 'b')), codec, writer, {
        headers: { requestId: 'r1' },
      });
      expect(channel.publishCalls.map((m) => headersOf(m))).toEqual([expected, expected, expected]);
      expect(channel.appendCalls.map((m) => headersOf(m))).toEqual([expected]);
    });

    it('carries the headers on the repair of a failed append', async () => {
      channel.appendMessage.mockRejectedValueOnce(new Error('network'));
      await pipeStream(streamOf<TestEvent>(...textEvents('m1', 'a', 'b')), codec, writer, {
        headers: { requestId: 'r1' },
      });
      expect(channel.updateCalls.map((m) => headersOf(m))).toEqual([expected]);
    });

    it('stamps every message an event encodes to', async () => {
      await pipeStream(streamOf<SplitEvent>({ type: 'both', a: 'x', b: 'y' }), createSplitCodec(), writer, {
        headers: { requestId: 'r1' },
      });
      expect(channel.publishCalls.map((m) => headersOf(m))).toEqual([{ requestId: 'r1' }, { requestId: 'r1' }]);
    });
  });

  describe('error', () => {
    it('rejects PipeFailed with the cause when the source throws', async () => {
      await expect(
        pipeStream(
          erroringIterableOf<TestEvent>([{ type: 'note', text: 'a' }], new Error('provider down')),
          codec,
          writer,
        ),
      ).rejects.toBeErrorInfo({
        code: ErrorCode.PipeFailed,
        message: 'unable to pipe; source failed: provider down',
      });
      // The event read before the source threw is on the channel.
      expect(channel.publishCalls).toHaveLength(1);
    });

    it('stops at a failed publish and names the event in the error', async () => {
      channel.publish.mockRejectedValueOnce(new Ably.ErrorInfo('rejected', 40160, 401));
      await expect(
        pipeStream(
          streamOf<TestEvent>({ type: 'note', text: 'first' }, { type: 'note', text: 'second' }),
          codec,
          writer,
        ),
      ).rejects.toBeErrorInfo({
        code: ErrorCode.PipeFailed,
        message: 'unable to pipe; write failed for event {"type":"note","text":"first"}: rejected',
        cause: { code: 40160 },
      });
      expect(channel.publish).toHaveBeenCalledTimes(1);
    });

    it('logs a source that throws at error', async () => {
      const logHandler = vi.fn();
      const logger = makeLogger({ logLevel: LogLevel.Error, logHandler });
      await expect(
        pipeStream(erroringIterableOf<TestEvent>([], new Error('provider down')), codec, writer, { logger }),
      ).rejects.toBeErrorInfoWithCode(ErrorCode.PipeFailed);
      expect(logHandler).toHaveBeenCalledTimes(1);
      expect(logHandler).toHaveBeenCalledWith(expect.stringContaining('pipeEach(); pipe failed'), LogLevel.Error, {
        step: 'source failed',
        error: 'provider down',
      });
    });

    it('logs a failed write at error, with no event content', async () => {
      channel.publish.mockRejectedValueOnce(new Ably.ErrorInfo('rejected', 40160, 401));
      const logHandler = vi.fn();
      const logger = makeLogger({ logLevel: LogLevel.Error, logHandler });
      await expect(
        pipeStream(streamOf<TestEvent>({ type: 'note', text: 'secret' }), codec, writer, { logger }),
      ).rejects.toBeErrorInfoWithCode(ErrorCode.PipeFailed);
      expect(logHandler).toHaveBeenCalledTimes(1);
      expect(logHandler).toHaveBeenCalledWith(expect.stringContaining('pipeEach(); pipe failed'), LogLevel.Error, {
        step: 'write failed',
        error: 'rejected',
      });
      expect(JSON.stringify(logHandler.mock.calls)).not.toContain('secret');
    });

    it("stops at an event whose message lacks the codec's name or id, writing nothing for it", async () => {
      const misnamed: Codec<TestEvent> = {
        id: 'misnamed',
        name: 'ai',
        encode: () => [{ message: { name: 'chat', data: 'x', extras: { ai: { codec: 'misnamed', type: 'note' } } } }],
        decode: () => [],
      };
      const error = await rejectionOf(pipeStream(streamOf<TestEvent>({ type: 'note', text: 'x' }), misnamed, writer));
      expect(error).toBeErrorInfo({ code: ErrorCode.PipeFailed, cause: { code: ErrorCode.InvalidArgument } });
      expect((error as Ably.ErrorInfo).message).toContain("encoded a message named 'chat'");
      expect(channel.publishCalls).toHaveLength(0);
    });

    it('stops when the codec cannot encode an event', async () => {
      // CAST: an event outside the union, to exercise the encode failure path.
      const rogue = { type: 'rogue' } as unknown as TestEvent;
      const error = await rejectionOf(
        pipeStream(streamOf<TestEvent>(rogue, { type: 'note', text: 'x' }), codec, writer),
      );
      expect(error).toBeErrorInfo({ code: ErrorCode.PipeFailed, cause: { code: ErrorCode.InvalidArgument } });
      expect((error as Ably.ErrorInfo).message).toContain('encode failed for event {"type":"rogue"}');
      expect(channel.publishCalls).toHaveLength(0);
    });

    it('cuts a long event short in the error message', async () => {
      channel.publish.mockRejectedValueOnce(new Error('rejected'));
      const error = await rejectionOf(
        pipeStream(streamOf<TestEvent>({ type: 'note', text: 'x'.repeat(500) }), codec, writer),
      );
      const { message } = error as Ably.ErrorInfo;
      expect(message.length).toBeLessThan(300);
      expect(message).toContain('…: rejected');
    });

    it('carries on past a failed append and resolves once repaired', async () => {
      channel.appendMessage.mockRejectedValueOnce(new Error('network'));
      const result = await pipeStream(streamOf<TestEvent>(...textEvents('m1', 'a', 'b')), codec, writer);
      expect(result).toEqual({ lastPublishSerial: 'serial-3', serial: 'serial-3' });
      // The first delta publishes; the second is the one append, and it fails.
      // The end waits for the stream's acks and the repair rewrites the deltas'
      // message with the text so far under the last delta's extras.
      expect(channel.appendMessage).toHaveBeenCalledTimes(1);
      expect(channel.updateCalls).toEqual([
        {
          serial: 'serial-2',
          name: 'ai',
          data: 'ab',
          extras: { ai: { codec: 'test-codec', type: 'text-delta', stream: true, fields: { id: 'm1' } } },
        },
      ]);
    });

    it('rejects PipeFailed when a repair fails', async () => {
      channel.appendMessage.mockRejectedValueOnce(new Error('network'));
      channel.updateMessage.mockRejectedValueOnce(new Ably.ErrorInfo('still down', 50000, 500));
      const error = await rejectionOf(pipeStream(streamOf<TestEvent>(...textEvents('m1', 'a', 'b')), codec, writer));
      expect(error).toBeErrorInfo({
        code: ErrorCode.PipeFailed,
        cause: { code: ErrorCode.StreamedMessageFinalizeFailed },
      });
      expect((error as Ably.ErrorInfo).message).toContain('for event {"type":"text-end","id":"m1"}');
    });

    it('keeps the first failure as the error when the repair after it also fails', async () => {
      // The second delta's append fails and is left pending; the note's publish
      // then fails and ends the pipe. The flush that follows tries the repair,
      // which fails too, and the publish failure is still the rejection.
      channel.appendMessage.mockRejectedValueOnce(new Error('network'));
      channel.publish
        .mockResolvedValueOnce({ serials: ['serial-1'] })
        .mockResolvedValueOnce({ serials: ['serial-2'] })
        .mockRejectedValueOnce(new Error('rejected'));
      channel.updateMessage.mockRejectedValueOnce(new Error('still down'));
      const error = await rejectionOf(
        pipeStream(
          streamOf<TestEvent>(...textEvents('m1', 'a', 'b').slice(0, 3), { type: 'note', text: 'late' }),
          codec,
          writer,
        ),
      );
      expect(error).toBeErrorInfo({ code: ErrorCode.PipeFailed });
      expect((error as Ably.ErrorInfo).message).toContain('write failed for event {"type":"note","text":"late"}');
      expect(channel.updateMessage).toHaveBeenCalledTimes(1);
    });

    it('releases the source after an error', async () => {
      channel.publish.mockRejectedValueOnce(new Error('rejected'));
      const source = streamOf<TestEvent>({ type: 'note', text: 'first' });
      await expect(pipeStream(source, codec, writer)).rejects.toBeErrorInfoWithCode(ErrorCode.PipeFailed);
      expect(source.locked).toBe(false);
    });
  });
});

/**
 * An iterator that never yields but reports `return()` through the given
 * fixture state, for testing release on cancel.
 * @param iterable - The fixture iterable whose `return` flag to reuse.
 * @param state - The fixture's state.
 * @param state.returned - Set when `return()` is called.
 * @returns The iterator.
 */
const neverYielding = <E>(iterable: AsyncIterable<E>, state: { returned: boolean }): AsyncIterator<E> => {
  const inner = iterable[Symbol.asyncIterator]();
  return {
    next: async () => neverSettles(),
    return: async () => {
      state.returned = true;
      return inner.return ? inner.return() : { done: true, value: undefined };
    },
  };
};

/**
 * An iterator that never yields and whose `return()` rejects, the way a
 * provider generator does when its `finally` block throws.
 * @param state - The fixture state whose `returned` flag to set.
 * @param state.returned - Set when `return()` is called.
 * @returns The iterator.
 */
const returnRejecting = <E>(state: { returned: boolean }): AsyncIterator<E> => ({
  next: async () => neverSettles(),
  // eslint-disable-next-line @typescript-eslint/require-await -- fixture iterator: an async throw is the rejection under test
  return: async () => {
    state.returned = true;
    throw new Error('teardown failed');
  },
});

/**
 * An iterator that never yields and whose `return()` throws synchronously, as
 * a hand-rolled iterator can.
 * @param state - The fixture state whose `returned` flag to set.
 * @param state.returned - Set when `return()` is called.
 * @returns The iterator.
 */
const returnThrowing = <E>(state: { returned: boolean }): AsyncIterator<E> => ({
  next: async () => neverSettles(),
  return: () => {
    state.returned = true;
    throw new Error('teardown failed');
  },
});

/**
 * Drain the iterable pipe, collecting what it yields.
 * @param iterable - The iterable pipe.
 * @returns What was yielded, and the error the loop threw, if any.
 */
const drain = async <E>(
  iterable: AsyncIterable<WrittenEvent<E>>,
): Promise<{ yielded: WrittenEvent<E>[]; error: unknown }> => {
  const yielded: WrittenEvent<E>[] = [];
  try {
    for await (const published of iterable) yielded.push(published);
  } catch (error) {
    return { yielded, error };
  }
  return { yielded, error: undefined };
};

describe('pipeEach', () => {
  let channel: MockChannel;
  let writer: PipeWriter;
  let codec: Codec<TestEvent>;

  beforeEach(() => {
    channel = createMockChannel();
    writer = createPipeWriter(channel);
    codec = createTestCodec();
  });

  it('yields each event with the serial of the message it landed on', async () => {
    const events: TestEvent[] = [...textEvents('m1', 'a', 'b'), { type: 'note', text: 'n' }, { type: 'ping' }];
    const { yielded, error } = await drain(pipeEach(streamOf(...events), codec, writer));
    expect(error).toBeUndefined();
    // The first delta publishes the stream's message and the second appends
    // to it, so both land on its serial. The ping encodes to nothing.
    expect(yielded).toEqual([
      { event: events[0], serial: 'serial-1' },
      { event: events[1], serial: 'serial-2' },
      { event: events[2], serial: 'serial-2' },
      { event: events[3], serial: 'serial-3' },
      { event: events[4], serial: 'serial-4' },
      { event: events[5], serial: undefined },
    ]);
  });

  it('writes nothing until the loop asks for the first event', async () => {
    const iterable = pipeEach(streamOf<TestEvent>({ type: 'note', text: 'n' }), codec, writer);
    await flushMicrotasks();
    expect(channel.publish).not.toHaveBeenCalled();
    await drain(iterable);
    expect(channel.publish).toHaveBeenCalledTimes(1);
  });

  it('does not read the next event while the loop body runs', async () => {
    let pulls = 0;
    const source: AsyncIterable<TestEvent> = {
      [Symbol.asyncIterator]: () => ({
        // eslint-disable-next-line @typescript-eslint/require-await -- fixture iterator
        next: async () => {
          pulls += 1;
          return pulls > 2 ? { done: true, value: undefined } : { done: false, value: { type: 'note', text: 'n' } };
        },
      }),
    };
    for await (const published of pipeEach(source, codec, writer)) {
      expect(published.event.type).toBe('note');
      const before = pulls;
      await flushMicrotasks();
      expect(pulls).toBe(before);
    }
    expect(pulls).toBe(3);
  });

  it('yields an append before its ack', async () => {
    let ack: (() => void) | undefined;
    channel.appendMessage.mockImplementationOnce(
      async () =>
        new Promise<Ably.UpdateDeleteResult>((resolve) => {
          ack = () => {
            resolve({ versionSerial: 'serial-2:v1' });
          };
        }),
    );
    const iterator = pipeEach(streamOf<TestEvent>(...textEvents('m1', 'a', 'b')), codec, writer)[
      Symbol.asyncIterator
    ]();
    await iterator.next();
    await iterator.next();
    await expect(iterator.next()).resolves.toEqual({
      done: false,
      value: { event: { type: 'text-delta', id: 'm1', delta: 'b' }, serial: 'serial-2' },
    });
    // Leaving the loop waits for the append's ack before it repairs and returns.
    const leaving = iterator.return();
    ack?.();
    await leaving;
  });

  it('flushes and repairs what it wrote when the source ends', async () => {
    channel.appendMessage.mockRejectedValueOnce(new Error('network'));
    const events: TestEvent[] = [
      { type: 'text-start', id: 'm1' },
      { type: 'text-delta', id: 'm1', delta: 'a' },
      { type: 'text-delta', id: 'm1', delta: 'b' },
    ];
    const { error } = await drain(pipeEach(streamOf(...events), codec, writer));
    expect(error).toBeUndefined();
    expect(channel.updateCalls).toHaveLength(1);
    expect(channel.updateCalls[0]?.data).toBe('ab');
  });

  it('throws PipeFailed from the closer when its repair fails, and does not yield it', async () => {
    channel.appendMessage.mockRejectedValueOnce(new Error('network'));
    channel.updateMessage.mockRejectedValueOnce(new Ably.ErrorInfo('still down', 50000, 500));
    const { yielded, error } = await drain(pipeEach(streamOf(...textEvents('m1', 'a', 'b')), codec, writer));
    expect(error).toBeErrorInfo({
      code: ErrorCode.PipeFailed,
      cause: { code: ErrorCode.StreamedMessageFinalizeFailed },
    });
    expect(yielded.map((p) => p.event.type)).toEqual(['text-start', 'text-delta', 'text-delta']);
  });

  it('repairs what it wrote before throwing when the pipe itself fails', async () => {
    // The second delta's append fails and is held; the note's publish then
    // fails and ends the loop. The repair runs before the failure is thrown.
    channel.appendMessage.mockRejectedValueOnce(new Error('network'));
    channel.publish
      .mockResolvedValueOnce({ serials: ['serial-1'] })
      .mockResolvedValueOnce({ serials: ['serial-2'] })
      .mockRejectedValueOnce(new Ably.ErrorInfo('publish refused', 50000, 500));
    const events: TestEvent[] = [
      { type: 'text-start', id: 'm1' },
      { type: 'text-delta', id: 'm1', delta: 'a' },
      { type: 'text-delta', id: 'm1', delta: 'b' },
      { type: 'note', text: 'n' },
    ];
    const { yielded, error } = await drain(pipeEach(streamOf(...events), codec, writer));
    expect(error).toBeErrorInfo({ code: ErrorCode.PipeFailed, cause: { code: 50000 } });
    expect(yielded).toHaveLength(3);
    expect(channel.updateCalls).toHaveLength(1);
    expect(channel.updateCalls[0]?.data).toBe('ab');
  });

  it('keeps the failure as the error when the repair after it also fails', async () => {
    channel.appendMessage.mockRejectedValueOnce(new Error('network'));
    channel.updateMessage.mockRejectedValueOnce(new Ably.ErrorInfo('still down', 50000, 500));
    // CAST: force a type the codec has no row for past the compile-time check.
    const rogue = { type: 'rogue' } as unknown as TestEvent;
    const events: TestEvent[] = [{ type: 'text-start', id: 'm1' }, ...textEvents('m1', 'a', 'b').slice(1, 3), rogue];
    const { error } = await drain(pipeEach(streamOf(...events), codec, writer));
    expect(error).toBeErrorInfo({ code: ErrorCode.PipeFailed, cause: { code: ErrorCode.InvalidArgument } });
    expect(channel.updateMessage).toHaveBeenCalledTimes(1);
  });

  it('repairs on break, writes no closer, and releases the source', async () => {
    channel.appendMessage.mockRejectedValueOnce(new Error('network'));
    const { iterable, state } = asyncIterableOf<TestEvent>(...textEvents('m1', 'a', 'b'));
    for await (const { event } of pipeEach(iterable, codec, writer)) {
      if (event.type === 'text-delta' && event.delta === 'b') break;
    }
    expect(state.returned).toBe(true);
    // The failed append is repaired before the loop exits, and the closer is never written.
    expect(channel.updateCalls.map((m) => m.data as unknown)).toEqual(['ab']);
    expect(channel.publishCalls.map((m) => m.data as unknown)).toEqual(['', 'a']);
  });

  it('throws PipeFailed from the loop exit when the repair after a break fails', async () => {
    channel.appendMessage.mockRejectedValueOnce(new Error('network'));
    channel.updateMessage.mockRejectedValueOnce(new Ably.ErrorInfo('still down', 50000, 500));
    const { iterable, state } = asyncIterableOf<TestEvent>(...textEvents('m1', 'a', 'b'));
    const run = async (): Promise<void> => {
      for await (const { event } of pipeEach(iterable, codec, writer)) {
        if (event.type === 'text-delta' && event.delta === 'b') break;
      }
    };
    await expect(run()).rejects.toBeErrorInfo({
      code: ErrorCode.PipeFailed,
      message: 'unable to pipe; repair failed: unable to repair stream; 1 of 1 repairs failed',
      cause: { code: ErrorCode.StreamedMessageFinalizeFailed },
    });
    expect(state.returned).toBe(true);
  });

  it('repairs when the loop body throws, and the throw reaches the caller', async () => {
    channel.appendMessage.mockRejectedValueOnce(new Error('network'));
    const { iterable, state } = asyncIterableOf<TestEvent>(...textEvents('m1', 'a', 'b'));
    const thrown = new Error('loop body failed');
    const run = async (): Promise<void> => {
      for await (const { event } of pipeEach(iterable, codec, writer)) {
        if (event.type === 'text-delta' && event.delta === 'b') throw thrown;
      }
    };
    await expect(run()).rejects.toBe(thrown);
    expect(state.returned).toBe(true);
    expect(channel.updateCalls.map((m) => m.data as unknown)).toEqual(['ab']);
  });

  it('keeps the loop body throw and logs a repair that also fails', async () => {
    channel.appendMessage.mockRejectedValueOnce(new Error('network'));
    channel.updateMessage.mockRejectedValueOnce(new Ably.ErrorInfo('still down', 50000, 500));
    const logHandler = vi.fn();
    const logger = makeLogger({ logLevel: LogLevel.Error, logHandler });
    const { iterable } = asyncIterableOf<TestEvent>(...textEvents('m1', 'a', 'b'));
    const thrown = new Error('loop body failed');
    const run = async (): Promise<void> => {
      for await (const { event } of pipeEach(iterable, codec, writer, { logger })) {
        if (event.type === 'text-delta' && event.delta === 'b') throw thrown;
      }
    };
    await expect(run()).rejects.toBe(thrown);
    expect(logHandler).toHaveBeenCalledWith(
      expect.stringContaining('pipeEach(); repair failed'),
      LogLevel.Error,
      expect.objectContaining({ error: expect.stringContaining('1 of 1 repairs failed') as unknown }),
    );
  });

  it('throws OperationCancelled when the signal fires, after repairing what it wrote', async () => {
    channel.appendMessage.mockRejectedValueOnce(new Error('network'));
    const controller = new AbortController();
    const source = abortingAfter<TestEvent>(
      controller,
      { type: 'text-start', id: 'm1' },
      { type: 'text-delta', id: 'm1', delta: 'a' },
      { type: 'text-delta', id: 'm1', delta: 'b' },
    );
    const { yielded, error } = await drain(pipeEach(source, codec, writer, { signal: controller.signal }));
    expect(error).toBeErrorInfoWithCode(ErrorCode.OperationCancelled);
    expect(yielded).toHaveLength(3);
    expect(channel.updateCalls.map((m) => m.data as unknown)).toEqual(['ab']);
  });

  it('throws PipeFailed when the repair after the signal fails', async () => {
    channel.appendMessage.mockRejectedValueOnce(new Error('network'));
    channel.updateMessage.mockRejectedValueOnce(new Ably.ErrorInfo('still down', 50000, 500));
    const controller = new AbortController();
    const source = abortingAfter<TestEvent>(controller, ...textEvents('m1', 'a', 'b').slice(0, 3));
    const { error } = await drain(pipeEach(source, codec, writer, { signal: controller.signal }));
    expect(error).toBeErrorInfo({
      code: ErrorCode.PipeFailed,
      cause: { code: ErrorCode.StreamedMessageFinalizeFailed },
    });
  });

  it('removes the abort listener after every pull when the signal never fires', async () => {
    const controller = new AbortController();
    const added = vi.spyOn(controller.signal, 'addEventListener');
    const removed = vi.spyOn(controller.signal, 'removeEventListener');
    const events: TestEvent[] = Array.from({ length: 50 }, (_, i) => ({ type: 'note', text: `n${String(i)}` }));
    const { error } = await drain(pipeEach(streamOf(...events), codec, writer, { signal: controller.signal }));
    expect(error).toBeUndefined();
    // One listener per pull, the final done pull included, each removed once its race settles.
    expect(added).toHaveBeenCalledTimes(events.length + 1);
    expect(removed).toHaveBeenCalledTimes(events.length + 1);
  });

  it('throws OperationCancelled when the signal fires while a read is pending, and releases the source', async () => {
    const controller = new AbortController();
    const source = neverEndingStream<TestEvent>();
    const iterator = pipeEach(source, codec, writer, { signal: controller.signal })[Symbol.asyncIterator]();
    const pending = iterator.next();
    controller.abort();
    await expect(pending).rejects.toBeErrorInfoWithCode(ErrorCode.OperationCancelled);
    expect(source.locked).toBe(false);
    expect(channel.publish).not.toHaveBeenCalled();
  });

  it('yields an update with the serial of the stream it replaces', async () => {
    const events: TestEvent[] = [
      { type: 'text-start', id: 'm1' },
      { type: 'text-delta', id: 'm1', delta: 'draft' },
      { type: 'text-replace', id: 'm1', text: 'final' },
    ];
    const { yielded, error } = await drain(pipeEach(streamOf(...events), codec, writer));
    expect(error).toBeUndefined();
    // The delta opened the stream's message at serial-2, and the update lands on it.
    expect(yielded[2]).toEqual({ event: events[2], serial: 'serial-2' });
    expect(channel.updateCalls.map((m) => m.data as unknown)).toEqual(['final']);
  });

  it('throws OperationCancelled at once for an already-aborted signal, writing nothing', async () => {
    const controller = new AbortController();
    controller.abort();
    const { error } = await drain(
      pipeEach(streamOf<TestEvent>({ type: 'note', text: 'n' }), codec, writer, { signal: controller.signal }),
    );
    expect(error).toBeErrorInfoWithCode(ErrorCode.OperationCancelled);
    expect(channel.publish).not.toHaveBeenCalled();
  });

  it('throws PipeFailed with the cause when the source throws', async () => {
    const { error } = await drain(
      pipeEach(erroringIterableOf<TestEvent>([], new Ably.ErrorInfo('upstream', 50000, 500)), codec, writer),
    );
    expect(error).toBeErrorInfo({ code: ErrorCode.PipeFailed, cause: { code: 50000 } });
  });

  it("throws PipeFailed from the loop for a message without the codec's id", async () => {
    const unstamped: Codec<TestEvent> = {
      id: 'unstamped',
      name: 'ai',
      encode: () => [{ message: { name: 'ai', data: 'x', extras: { ai: { type: 'note' } } } }],
      decode: () => [],
    };
    const { yielded, error } = await drain(
      pipeEach(streamOf<TestEvent>({ type: 'note', text: 'x' }), unstamped, writer),
    );
    expect(error).toBeErrorInfo({ code: ErrorCode.PipeFailed, cause: { code: ErrorCode.InvalidArgument } });
    expect(yielded).toHaveLength(0);
    expect(channel.publishCalls).toHaveLength(0);
  });

  it('throws PipeFailed naming the event when the codec cannot encode it', async () => {
    // CAST: force a type the codec has no row for past the compile-time check.
    const rogue = { type: 'rogue' } as unknown as TestEvent;
    const { error } = await drain(pipeEach(streamOf(rogue), codec, writer));
    expect(error).toBeErrorInfo({ code: ErrorCode.PipeFailed, cause: { code: ErrorCode.InvalidArgument } });
    expect((error as Ably.ErrorInfo).message).toContain('encode failed for event {"type":"rogue"}');
  });

  it("stamps the call's headers on every message", async () => {
    await drain(pipeEach(streamOf(...textEvents('m1', 'a', 'b')), codec, writer, { headers: { requestId: 'r1' } }));
    const written = [...channel.publishCalls, ...channel.appendCalls];
    expect(written.map((m) => headersOf(m))).toEqual(written.map(() => ({ requestId: 'r1' })));
  });
});
