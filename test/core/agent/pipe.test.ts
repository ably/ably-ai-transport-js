import * as Ably from '@ably/pubsub-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { MessageHeaders, PipeResult, PipeSource } from '../../../src/core/agent/index.js';
import { ErrorCode } from '../../../src/errors.js';
import { type Logger, LogLevel, makeLogger } from '../../../src/logger.js';
import {
  createMockChannel,
  failNextStream,
  headersOf,
  type MockChannel,
  streamAt,
  streamStateOf,
} from '../../helper/mock-channel.js';
import { flushMicrotasks, nextMacrotask, rejectionOf } from '../../helper/streams.js';
import {
  abortingAfter,
  asyncIterableOf,
  erroringIterableOf,
  neverEndingStream,
  neverSettles,
  streamOf,
  TEST_MESSAGE_NAME,
  testAdapter,
  type TestEvent,
  textEvents,
} from '../../helper/test-events.js';

/** What a test gives a pipe: its signal, and the headers and logger of the adapter that runs it. */
interface PipeTestOptions {
  signal?: AbortSignal;
  headers?: MessageHeaders;
  logger?: Logger;
}

/**
 * Pipe a source through a new test adapter over the channel.
 * @param source - The events to pipe.
 * @param channel - The channel the adapter writes to.
 * @param options - The pipe's signal, and the adapter's headers and logger.
 * @returns What the pipe resolves with.
 */
const pipeStream = async (
  source: PipeSource<TestEvent>,
  channel: MockChannel,
  options: PipeTestOptions = {},
): Promise<PipeResult> => {
  const { signal, headers, logger } = options;
  return testAdapter(channel, { headers, logger }).pipe(source, { signal });
};

/**
 * The messages the channel published or opened a stream with, in order: every message a subscriber sees created.
 * @param channel - The mock channel.
 * @returns The messages.
 */
const createdMessages = (channel: MockChannel): Ably.Message[] =>
  channel.writes.flatMap((w) => (w.kind === 'publish' || w.kind === 'open' ? [w.message] : []));

/** The message of a stream that could not be repaired, before the stream's own error. */
const REPAIR_FAILED = 'unable to repair stream; a write to its message failed and the message could not be repaired';

describe('pipe', () => {
  let channel: MockChannel;

  beforeEach(() => {
    channel = createMockChannel();
  });

  describe('complete', () => {
    it('writes each event and resolves with the serial of the last publish', async () => {
      const result = await pipeStream(
        streamOf<TestEvent>(...textEvents('m1', 'Hello', ' world'), { type: 'note', text: 'done' }),
        channel,
      );
      // The start, the end and the note are publishes, and the first delta
      // opens the stream's message; only the second delta is a patch.
      expect(result).toEqual({ lastPublishSerial: 'serial-4' });
      expect(channel.writes).toEqual([
        { kind: 'publish', serial: 'serial-1', message: { name: TEST_MESSAGE_NAME, data: textEvents('m1')[0] } },
        {
          kind: 'open',
          serial: 'serial-2',
          message: {
            name: TEST_MESSAGE_NAME,
            data: { type: 'text-delta', id: 'm1', delta: 'Hello' },
            extras: { ai: { streamState: 'streaming' } },
          },
        },
        {
          kind: 'patch',
          serial: 'serial-2',
          message: { patches: { data: [{ op: 'append', path: '/delta', data: ' world' }] } },
        },
        { kind: 'update', serial: 'serial-2', message: { extras: { ai: { streamState: 'complete' } } } },
        { kind: 'close', serial: 'serial-2' },
        { kind: 'publish', serial: 'serial-3', message: { name: TEST_MESSAGE_NAME, data: textEvents('m1')[1] } },
        {
          kind: 'publish',
          serial: 'serial-4',
          message: { name: TEST_MESSAGE_NAME, data: { type: 'note', text: 'done' } },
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
        channel,
      );
      // The last event patches the message the first delta opened; the last publish is the note.
      expect(result).toEqual({ lastPublishSerial: 'serial-3' });
      expect(channel.writes.findLast((w) => w.kind === 'patch')).toEqual(
        expect.objectContaining({ kind: 'patch', serial: 'serial-2' }),
      );
    });

    it('skips an event the adapter publishes nothing for', async () => {
      const result = await pipeStream(streamOf<TestEvent>({ type: 'ping' }, { type: 'ping' }), channel);
      expect(result).toEqual({ lastPublishSerial: undefined });
      expect(channel.writes).toEqual([]);
    });

    it('reads an async iterable', async () => {
      const { iterable } = asyncIterableOf<TestEvent>({ type: 'note', text: 'a' }, { type: 'note', text: 'b' });
      const result = await pipeStream(iterable, channel);
      expect(result.lastPublishSerial).toBe('serial-2');
    });

    it('reads the next event only once the last one is written', async () => {
      const publishing = Promise.withResolvers<Ably.PublishResult>();
      channel.publish.mockReturnValueOnce(publishing.promise);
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
      const piped = pipeStream(source, channel);
      await nextMacrotask();
      expect(pulls).toBe(1);
      publishing.resolve({ serials: ['landed'] });
      await piped;
      expect(pulls).toBe(3);
    });

    it('releases a stream reader so the source can be read again', async () => {
      const source = streamOf<TestEvent>({ type: 'note', text: 'a' });
      await pipeStream(source, channel);
      expect(source.locked).toBe(false);
    });

    it('sets a stream the source never ended aborted and lets go of it, publishing no end event', async () => {
      const result = await pipeStream(
        streamOf<TestEvent>(
          { type: 'text-start', id: 'm1' },
          { type: 'text-delta', id: 'm1', delta: 'kept' },
          { type: 'text-delta', id: 'm1', delta: ' too' },
        ),
        channel,
      );
      expect(result).toEqual({ lastPublishSerial: 'serial-2' });
      const stream = streamAt(channel, 0);
      expect(stream.closed).toBe(true);
      expect(stream.message.data).toEqual({ type: 'text-delta', id: 'm1', delta: 'kept too' });
      expect(streamStateOf(stream.message)).toBe('aborted');
      expect(channel.publishCalls).toHaveLength(1);
    });
  });

  describe('cancelled', () => {
    it('stops reading when the signal fires and rejects OperationCancelled', async () => {
      const controller = new AbortController();
      const source = neverEndingStream<TestEvent>();
      const pending = pipeStream(source, channel, { signal: controller.signal });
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
        pipeStream(streamOf<TestEvent>({ type: 'note', text: 'a' }), channel, { signal: controller.signal }),
      ).rejects.toBeErrorInfoWithCode(ErrorCode.OperationCancelled);
      expect(channel.writes).toEqual([]);
    });

    it('returns the iterator of an async iterable it stops reading', async () => {
      const controller = new AbortController();
      const { iterable, state } = asyncIterableOf<TestEvent>({ type: 'note', text: 'a' });
      const pending = pipeStream({ [Symbol.asyncIterator]: () => neverYielding(iterable, state) }, channel, {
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
      const pending = pipeStream({ [Symbol.asyncIterator]: () => returnRejecting<TestEvent>(state) }, channel, {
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
      const pending = pipeStream({ [Symbol.asyncIterator]: () => returnThrowing<TestEvent>(state) }, channel, {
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

    it('releases a source whose return() gives a bare result without logging', async () => {
      const logHandler = vi.fn();
      const logger = makeLogger({ logLevel: LogLevel.Warn, logHandler });
      const controller = new AbortController();
      const state = { returned: false };
      const pending = pipeStream({ [Symbol.asyncIterator]: () => returnBareResult<TestEvent>(state) }, channel, {
        signal: controller.signal,
        logger,
      });
      controller.abort();
      await expect(pending).rejects.toBeErrorInfoWithCode(ErrorCode.OperationCancelled);
      expect(state.returned).toBe(true);
      await flushMicrotasks();
      expect(logHandler).not.toHaveBeenCalled();
    });

    it('writes nothing more after the cancel', async () => {
      const controller = new AbortController();
      const source = abortingAfter<TestEvent>(controller, { type: 'note', text: 'first' });
      await expect(pipeStream(source, channel, { signal: controller.signal })).rejects.toBeErrorInfoWithCode(
        ErrorCode.OperationCancelled,
      );
      expect(channel.publishCalls).toHaveLength(1);
    });

    it('sets the streams it left open aborted and lets go of them before rejecting on cancel, publishing no end event', async () => {
      const controller = new AbortController();
      const source = abortingAfter<TestEvent>(controller, ...textEvents('m1', 'a', 'b').slice(0, 3));
      await expect(pipeStream(source, channel, { signal: controller.signal })).rejects.toBeErrorInfoWithCode(
        ErrorCode.OperationCancelled,
      );
      const stream = streamAt(channel, 0);
      expect(stream.closed).toBe(true);
      expect(streamStateOf(stream.message)).toBe('aborted');
      expect(channel.publishCalls).toHaveLength(1);
    });

    it('rejects PipeFailed when the repair after a cancel fails', async () => {
      failNextStream(channel, new Ably.ErrorInfo('still down', 50000, 500));
      const controller = new AbortController();
      const source = abortingAfter<TestEvent>(controller, ...textEvents('m1', 'a', 'b').slice(0, 3));
      // The caller knows it cancelled; what it does not know is that the
      // channel is missing text, so the repair failure is the rejection.
      await expect(pipeStream(source, channel, { signal: controller.signal })).rejects.toBeErrorInfo({
        code: ErrorCode.PipeFailed,
        message: `unable to pipe; repair failed: ${REPAIR_FAILED}: still down`,
        cause: { code: ErrorCode.StreamedMessageFinalizeFailed },
      });
    });

    it('removes the abort listener after every pull when the signal never fires', async () => {
      const controller = new AbortController();
      const added = vi.spyOn(controller.signal, 'addEventListener');
      const removed = vi.spyOn(controller.signal, 'removeEventListener');
      const events: TestEvent[] = Array.from({ length: 50 }, (_, i) => ({ type: 'note', text: `n${String(i)}` }));
      await pipeStream(streamOf(...events), channel, { signal: controller.signal });
      // One listener per pull, the final done pull included, each removed once its race settles.
      expect(added).toHaveBeenCalledTimes(events.length + 1);
      expect(removed).toHaveBeenCalledTimes(events.length + 1);
    });
  });

  describe('headers', () => {
    const expected = { requestId: 'r1' };

    it("carries the adapter's headers on every message it publishes or opens, and on no patch", async () => {
      await pipeStream(streamOf<TestEvent>(...textEvents('m1', 'a', 'b')), channel, {
        headers: { requestId: 'r1' },
      });
      expect(createdMessages(channel).map((m) => headersOf(m))).toEqual([expected, expected, expected]);
      expect(streamAt(channel, 0).patchCalls.map((m) => headersOf(m))).toEqual([undefined]);
    });

    it("lays the pipe's headers over the adapter's on every message it publishes or opens, and on no patch", async () => {
      await testAdapter(channel, { headers: { region: 'eu', requestId: 'default' } }).pipe(
        streamOf<TestEvent>(...textEvents('m1', 'a', 'b')),
        { headers: { requestId: 'r1' } },
      );
      const laid = { region: 'eu', requestId: 'r1' };
      expect(createdMessages(channel).map((m) => headersOf(m))).toEqual([laid, laid, laid]);
      expect(streamAt(channel, 0).patchCalls.map((m) => headersOf(m))).toEqual([undefined]);
    });
  });

  describe('error', () => {
    it('sets a stream left open aborted when the source throws', async () => {
      const source = erroringIterableOf<TestEvent>(textEvents('m1', 'a').slice(0, 2), new Error('provider down'));
      await expect(pipeStream(source, channel)).rejects.toBeErrorInfoWithCode(ErrorCode.PipeFailed);
      expect(streamStateOf(streamAt(channel, 0).message)).toBe('aborted');
    });

    it('rejects PipeFailed with the cause when the source throws', async () => {
      await expect(
        pipeStream(erroringIterableOf<TestEvent>([{ type: 'note', text: 'a' }], new Error('provider down')), channel),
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
        pipeStream(streamOf<TestEvent>({ type: 'note', text: 'first' }, { type: 'note', text: 'second' }), channel),
      ).rejects.toBeErrorInfo({
        code: ErrorCode.PipeFailed,
        message: 'unable to pipe; write failed for event {"type":"note","text":"first"}: rejected',
        cause: { code: 40160 },
      });
      expect(channel.publish).toHaveBeenCalledTimes(1);
    });

    it('stops at a stream the channel refused to open and names the delta in the error', async () => {
      channel.newMessageStream.mockRejectedValueOnce(new Ably.ErrorInfo('rejected', 40160, 401));
      await expect(pipeStream(streamOf<TestEvent>(...textEvents('m1', 'a', 'b')), channel)).rejects.toBeErrorInfo({
        code: ErrorCode.PipeFailed,
        message: 'unable to pipe; write failed for event {"type":"text-delta","id":"m1","delta":"a"}: rejected',
        cause: { code: 40160 },
      });
      expect(channel.publishCalls).toHaveLength(1);
    });

    it('logs a source that throws at error', async () => {
      const logHandler = vi.fn();
      const logger = makeLogger({ logLevel: LogLevel.Error, logHandler });
      await expect(
        pipeStream(erroringIterableOf<TestEvent>([], new Error('provider down')), channel, { logger }),
      ).rejects.toBeErrorInfoWithCode(ErrorCode.PipeFailed);
      expect(logHandler).toHaveBeenCalledTimes(1);
      expect(logHandler).toHaveBeenCalledWith(
        expect.stringContaining('AgentAdapter.pipe(); source failed'),
        LogLevel.Error,
        expect.objectContaining({ error: 'provider down' }),
      );
    });

    it('logs a failed write at error, with no event content', async () => {
      channel.publish.mockRejectedValueOnce(new Ably.ErrorInfo('rejected', 40160, 401));
      const logHandler = vi.fn();
      const logger = makeLogger({ logLevel: LogLevel.Error, logHandler });
      await expect(
        pipeStream(streamOf<TestEvent>({ type: 'note', text: 'secret' }), channel, { logger }),
      ).rejects.toBeErrorInfoWithCode(ErrorCode.PipeFailed);
      expect(logHandler).toHaveBeenCalledTimes(1);
      expect(logHandler).toHaveBeenCalledWith(
        expect.stringContaining('EventWriter.write(); failed, the writer has stopped'),
        LogLevel.Error,
        expect.objectContaining({ error: 'rejected' }),
      );
      expect(JSON.stringify(logHandler.mock.calls)).not.toContain('secret');
    });

    it('stops when the adapter cannot write an event', async () => {
      // CAST: an event outside the union, which the adapter does not know.
      const rogue = { type: 'rogue' } as unknown as TestEvent;
      const error = await rejectionOf(pipeStream(streamOf<TestEvent>(rogue, { type: 'note', text: 'x' }), channel));
      expect(error).toBeErrorInfo({ code: ErrorCode.PipeFailed, cause: { code: ErrorCode.InvalidArgument } });
      // CAST: asserted to be an ErrorInfo above.
      expect((error as Ably.ErrorInfo).message).toBe(
        'unable to pipe; write failed for event {"type":"rogue"}: unable to pipe; unknown type \'rogue\'',
      );
      expect(channel.writes).toEqual([]);
    });

    it('quotes an event JSON cannot render as a string in the error message', async () => {
      // An event outside the union that refers to itself, which JSON.stringify refuses.
      const circular: Record<string, unknown> = { type: 'rogue' };
      circular.self = circular;
      // CAST: deliberately outside the union, which the adapter does not know.
      const rogue = circular as unknown as TestEvent;
      const error = await rejectionOf(pipeStream(streamOf<TestEvent>(rogue), channel));
      expect(error).toBeErrorInfo({ code: ErrorCode.PipeFailed });
      // CAST: asserted to be an ErrorInfo above.
      expect((error as Ably.ErrorInfo).message).toContain('write failed for event [object Object]');
    });

    it('cuts a long event short in the error message', async () => {
      channel.publish.mockRejectedValueOnce(new Error('rejected'));
      const error = await rejectionOf(
        pipeStream(streamOf<TestEvent>({ type: 'note', text: 'x'.repeat(500) }), channel),
      );
      // CAST: a pipe rejects with an ErrorInfo.
      const { message } = error as Ably.ErrorInfo;
      expect(message.length).toBeLessThan(300);
      expect(message).toContain('…: unable to write; rejected');
    });

    it('rejects PipeFailed when a repair fails', async () => {
      failNextStream(channel, new Ably.ErrorInfo('still down', 50000, 500));
      const error = await rejectionOf(pipeStream(streamOf<TestEvent>(...textEvents('m1', 'a', 'b')), channel));
      expect(error).toBeErrorInfo({
        code: ErrorCode.PipeFailed,
        cause: { code: ErrorCode.StreamedMessageFinalizeFailed, cause: { code: 50000 } },
      });
      // CAST: asserted to be an ErrorInfo above.
      expect((error as Ably.ErrorInfo).message).toContain('write failed for event {"type":"text-end","id":"m1"}');
      expect(channel.publishCalls).toHaveLength(1);
    });

    it('keeps the source failure as the error when the repair after it also fails', async () => {
      // The delta opens a stream that cannot be repaired; the source then
      // throws and ends the pipe. The close that follows fails too, and the
      // source's failure is still the rejection.
      failNextStream(channel, new Error('still down'));
      const logHandler = vi.fn();
      const logger = makeLogger({ logLevel: LogLevel.Error, logHandler });
      const error = await rejectionOf(
        pipeStream(
          erroringIterableOf<TestEvent>([{ type: 'text-delta', id: 'm1', delta: 'a' }], new Error('provider down')),
          channel,
          { logger },
        ),
      );
      expect(error).toBeErrorInfo({
        code: ErrorCode.PipeFailed,
        message: 'unable to pipe; source failed: provider down',
      });
      expect(logHandler).toHaveBeenCalledWith(
        expect.stringContaining('EventWriter.close(); a stream could not be repaired'),
        LogLevel.Error,
        expect.objectContaining({ key: 'm1', serial: 'serial-1', error: 'still down' }),
      );
    });

    it('releases the source after an error', async () => {
      channel.publish.mockRejectedValueOnce(new Error('rejected'));
      const source = streamOf<TestEvent>({ type: 'note', text: 'first' });
      await expect(pipeStream(source, channel)).rejects.toBeErrorInfoWithCode(ErrorCode.PipeFailed);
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
 * An iterator that never yields and whose `return()` hands back its result
 * directly rather than in a promise, as a hand-rolled iterator in plain
 * JavaScript can.
 * @param state - The fixture state whose `returned` flag to set.
 * @param state.returned - Set when `return()` is called.
 * @returns The iterator.
 */
const returnBareResult = <E>(state: { returned: boolean }): AsyncIterator<E> => {
  const iterator = {
    next: async () => neverSettles(),
    return: (): IteratorResult<E> => {
      state.returned = true;
      return { done: true, value: undefined };
    },
  };
  // CAST: the type demands that return() give a promise, but `await` accepts
  // a bare result, and an untyped source can return one.
  return iterator as unknown as AsyncIterator<E>;
};
