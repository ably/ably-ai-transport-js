import * as Ably from '@ably/pubsub-core';
import { beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';

import type { ChannelWriter } from '../../../src/core/agent/index.js';
import { makeWrite, MessageStreams, type MessageStreamsOptions } from '../../../src/core/agent/message-streams.js';
import type { MessageWriter } from '../../../src/core/format.js';
import { ErrorCode } from '../../../src/errors.js';
import { LogLevel, makeLogger } from '../../../src/logger.js';
import { recordingLogger } from '../../helper/logger.js';
import {
  createMockChannel,
  failNextStream,
  type MockChannel,
  type MockMessageStream,
  streamAt,
  streamStateOf,
} from '../../helper/mock-channel.js';
import { nextMacrotask, rejectionOf } from '../../helper/streams.js';

/** The name the streams under test publish under. */
const NAME = 'events';

/** The message of a stream that could not be repaired, before the stream's own error. */
const REPAIR_FAILED = 'unable to repair stream; a write to its message failed and the message could not be repaired';

const channelError = (): Ably.ErrorInfo => new Ably.ErrorInfo('channel refused', 50000, 500);

const note = (text: string): Record<string, unknown> => ({ type: 'note', text });
const delta = (text: string, id = 't1'): Record<string, unknown> => ({ type: 'delta', id, delta: text });
const start = (id = 't1'): Record<string, unknown> => ({ type: 'start', id });
const end = (id = 't1'): Record<string, unknown> => ({ type: 'end', id });

/**
 * Message streams over a channel, as an adapter's factory creates them.
 * @param channel - The channel to write to.
 * @param options - The adapter's options.
 * @returns The streams.
 */
const streamsOn = (channel: ChannelWriter, options?: MessageStreamsOptions): MessageStreams =>
  new MessageStreams(channel, NAME, 'ai-transport-test', options);

/**
 * Write a delta as an adapter does: under its id, with its text at `/delta`.
 * @param out - The streams to write through.
 * @param text - The delta's text.
 * @param id - The stream's key.
 * @returns The serial the delta landed on.
 */
const append = async (out: MessageStreams, text: string, id = 't1'): Promise<string> =>
  out.patch(id, delta(text, id), [{ op: 'append', path: '/delta', data: text }]);

/**
 * Whether a promise has settled, once every microtask already queued has run:
 * a promise still pending then is waiting on something the test holds.
 * @param promise - The promise.
 * @returns True once it has resolved or rejected.
 */
const isSettled = async (promise: Promise<unknown>): Promise<boolean> => {
  let settled = false;
  const mark = (): void => {
    settled = true;
  };
  // A probe, not control flow: the test awaits the promise itself afterwards.
  promise.then(mark, mark);
  await nextMacrotask();
  return settled;
};

/**
 * Hold a stream's next flush or close until the test releases it.
 * @param stream - The stream.
 * @param method - The call to hold.
 * @returns The spy on the call, `release` to let it resolve, and `fail` to make it reject.
 */
const hold = (
  stream: MockMessageStream,
  method: 'flush' | 'close',
): { spy: MockInstance; release: () => void; fail: (error: Error) => void } => {
  const gate = Promise.withResolvers<boolean>();
  const spy = vi.spyOn(stream, method).mockImplementationOnce(async () => {
    await gate.promise;
  });
  return {
    spy,
    release: () => {
      gate.resolve(true);
    },
    fail: (error) => {
      gate.reject(error);
    },
  };
};

/**
 * The mock channel without `getMessage`, as a channel that cannot read a message is.
 * @param channel - The mock channel.
 * @returns The channel, less `getMessage`.
 */
const unreadable = (channel: MockChannel): ChannelWriter => ({
  publish: channel.publish,
  newMessageStream: channel.newMessageStream,
  adoptMessageStream: channel.adoptMessageStream,
});

/**
 * Open a message on the channel as another adapter would have, and streams that adopt it under `t1`.
 * @param channel - The mock channel the message is opened on.
 * @param on - The channel the streams write to.
 * @returns The streams, with no write of the setup left in `channel.writes`.
 */
const adopting = async (channel: MockChannel, on: ChannelWriter = channel): Promise<MessageStreams> => {
  const opened = await channel.newMessageStream({ name: NAME, data: delta('Hel') });
  channel.writes.length = 0;
  return streamsOn(on, { handoff: { streams: [{ key: 't1', serial: opened.serial }] } });
};

/**
 * A logger that hands what it logs at `level` and above to a spy.
 * @param level - The lowest level it logs.
 * @returns The logger and the spy.
 */
const spyLogger = (level: LogLevel): { logger: ReturnType<typeof makeLogger>; logHandler: MockInstance } => {
  const logHandler = vi.fn();
  return { logger: makeLogger({ logLevel: level, logHandler }), logHandler };
};

// A provider's code that knows one type, as each adapter's switch returns nothing for the rest.
const knownNote = (writes: MessageWriter, event: Record<string, unknown>): Promise<string> | undefined =>
  event.type === 'note' ? writes.publish(event) : undefined;

describe('message streams', () => {
  let channel: MockChannel;
  let out: MessageStreams;

  beforeEach(() => {
    channel = createMockChannel();
    out = streamsOn(channel);
  });

  it('write nothing when they are created', async () => {
    await nextMacrotask();
    expect(channel.writes).toEqual([]);
    expect(out.lastPublishSerial).toBeUndefined();
  });

  describe('an event that travels whole', () => {
    it('is published under the name, with the event as data, and resolves with the ack serial', async () => {
      await expect(out.publish(note('n'))).resolves.toBe('serial-1');
      expect(channel.writes).toEqual([
        { kind: 'publish', serial: 'serial-1', message: { name: NAME, data: note('n') } },
      ]);
      expect(out.lastPublishSerial).toBe('serial-1');
    });

    it("carries the adapter's headers", async () => {
      await streamsOn(channel, { headers: { turn: 't-1' } }).publish(note('n'));
      expect(channel.publishCalls).toEqual([{ name: NAME, data: note('n'), extras: { headers: { turn: 't-1' } } }]);
    });

    it('is flagged under extras.ephemeral when it is ephemeral, beside the headers', async () => {
      await out.publish(note('n'), { ephemeral: true });
      await streamsOn(channel, { headers: { turn: 't-1' } }).publish(note('n'), { ephemeral: true });
      expect(channel.publishCalls).toEqual([
        { name: NAME, data: note('n'), extras: { ephemeral: true } },
        { name: NAME, data: note('n'), extras: { headers: { turn: 't-1' }, ephemeral: true } },
      ]);
    });

    it("rejects with the channel's error, as thrown, when the channel refuses the publish", async () => {
      const refusal = channelError();
      channel.publish.mockRejectedValueOnce(refusal);
      await expect(out.publish(note('n'))).rejects.toBe(refusal);
      expect(out.lastPublishSerial).toBeUndefined();
    });

    it('rejects with InternalError when the ack carries no serial', async () => {
      // eslint-disable-next-line unicorn/no-null -- an ack reports a message a rule refused as null
      channel.publish.mockResolvedValueOnce({ serials: [null] });
      await expect(out.publish(note('n'))).rejects.toBeErrorInfo({
        code: ErrorCode.InternalError,
        statusCode: 500,
        message: 'unable to write; the publish returned no serial',
      });
    });

    it('rejects with an ErrorInfo when the channel throws something that is not one', async () => {
      channel.publish.mockRejectedValueOnce(new Error('socket hung up'));
      await expect(out.publish(note('n'))).rejects.toBeErrorInfo({
        code: ErrorCode.InternalError,
        statusCode: 500,
        message: 'unable to write; socket hung up',
      });
    });
  });

  describe('a delta', () => {
    it('opens a message stream with the first delta as its message, set streaming, and resolves with its serial', async () => {
      const headed = streamsOn(channel, { headers: { turn: 't-1' } });
      await expect(append(headed, 'Hel')).resolves.toBe('serial-1');
      expect(channel.writes).toEqual([
        {
          kind: 'open',
          serial: 'serial-1',
          message: {
            name: NAME,
            data: delta('Hel'),
            extras: { headers: { turn: 't-1' }, ai: { streamState: 'streaming' } },
          },
        },
      ]);
      expect(headed.lastPublishSerial).toBe('serial-1');
    });

    it('opens a message with no headers carrying the state alone under extras', async () => {
      await append(out, 'Hel');
      expect(channel.writes[0]).toMatchObject({ message: { extras: { ai: { streamState: 'streaming' } } } });
    });

    it('patches each later delta into the message at its path, and resolves with the same serial', async () => {
      await append(out, 'Hel');
      await out.publish(note('aside'));
      await expect(append(out, 'lo')).resolves.toBe('serial-1');
      expect(channel.writes.at(-1)).toEqual({
        kind: 'patch',
        serial: 'serial-1',
        message: { patches: { data: [{ op: 'append', path: '/delta', data: 'lo' }] } },
      });
      expect(streamAt(channel, 0).message.data).toEqual(delta('Hello'));
      expect(out.lastPublishSerial).toBe('serial-2');
    });

    it('patches at the path the adapter names', async () => {
      await out.patch('0', { delta: { text: 'a' } }, [{ op: 'append', path: '/delta/text', data: 'a' }]);
      await out.patch('0', { delta: { text: 'b' } }, [{ op: 'append', path: '/delta/text', data: 'b' }]);
      expect(streamAt(channel, 0).message.data).toEqual({ delta: { text: 'ab' } });
    });

    it('sends nothing for a later delta with no text', async () => {
      await append(out, 'a');
      await expect(append(out, '')).resolves.toBe('serial-1');
      expect(streamAt(channel, 0).patchCalls).toEqual([]);
    });

    it('sends a later delta’s operations as one patch, as they are, leaving out one with no text', async () => {
      await out.patch('0', { text: 'a', notes: 'x', more: '' }, []);
      await out.patch('0', { text: 'b', notes: 'y', more: '' }, [
        { op: 'append', path: '/text', data: 'b' },
        { op: 'append', path: '/more', data: '' },
        { op: 'append', path: '/notes', data: 'y' },
      ]);

      expect(streamAt(channel, 0).patchCalls).toEqual([
        {
          patches: {
            data: [
              { op: 'append', path: '/text', data: 'b' },
              { op: 'append', path: '/notes', data: 'y' },
            ],
          },
        },
      ]);
    });

    it('sends a set and a remove with a later delta’s appends, which the stream’s message takes', async () => {
      await out.patch('0', { status: 'pending', text: 'a', note: 'n' }, []);
      const operations: Ably.MessagePatchDataOperation[] = [
        { op: 'set', path: '/status', data: 'running' },
        { op: 'append', path: '/text', data: 'b' },
        { op: 'set', path: '/result', data: { ok: true } },
        { op: 'remove', path: '/note' },
      ];
      await out.patch('0', { status: 'running', text: 'b', result: { ok: true } }, operations);

      expect(streamAt(channel, 0).patchCalls).toEqual([{ patches: { data: operations } }]);
      expect(streamAt(channel, 0).message.data).toEqual({ status: 'running', text: 'ab', result: { ok: true } });
    });

    it('opens a stream of its own for each key', async () => {
      await append(out, 'a', 't1');
      await append(out, 'x', 't2');
      await append(out, 'b', 't1');
      await append(out, 'y', 't2');
      // CAST: Ably types `data` as `any`; the test compares it as a value.
      expect(channel.streams.map((s) => s.message.data as unknown)).toEqual([delta('ab', 't1'), delta('xy', 't2')]);
    });

    it("rejects with the channel's error, as thrown, when the channel refuses to open the stream", async () => {
      const refusal = channelError();
      channel.newMessageStream.mockRejectedValueOnce(refusal);
      await expect(append(out, 'a')).rejects.toBe(refusal);
    });

    it("rejects with the stream's error, as thrown, when the stream refuses the patch", async () => {
      await append(out, 'a');
      const refusal = new Ably.ErrorInfo('stream stopped', 40000, 400);
      vi.spyOn(streamAt(channel, 0), 'patch').mockImplementationOnce(() => {
        throw refusal;
      });
      await expect(append(out, 'b')).rejects.toBe(refusal);
    });
  });

  describe('an event that ends a stream', () => {
    it('sets the stream’s message complete and closes the stream, then is published as a message of its own', async () => {
      await append(out, 'a');
      await expect(out.publish(end(), { ends: 't1' })).resolves.toBe('serial-2');
      expect(channel.writes.slice(1)).toEqual([
        { kind: 'update', serial: 'serial-1', message: { extras: { ai: { streamState: 'complete' } } } },
        { kind: 'close', serial: 'serial-1' },
        { kind: 'publish', serial: 'serial-2', message: { name: NAME, data: end() } },
      ]);
    });

    it('keeps the message’s headers in the update that sets it complete, and leaves its data as it is', async () => {
      const headed = streamsOn(channel, { headers: { turn: 't-1' } });
      await append(headed, 'a');
      await append(headed, 'b');
      await headed.publish(end(), { ends: 't1' });
      expect(channel.writes[2]).toEqual({
        kind: 'update',
        serial: 'serial-1',
        message: { extras: { headers: { turn: 't-1' }, ai: { streamState: 'complete' } } },
      });
      expect(streamAt(channel, 0).message.data).toEqual(delta('ab'));
    });

    it('sets the message aborted with the stream’s abort message when the stream could not be repaired', async () => {
      failNextStream(channel, new Ably.ErrorInfo('still down', 50000, 500));
      await append(out, 'a');
      await rejectionOf(out.publish(end(), { ends: 't1' }));
      expect(channel.writes.slice(1)).toEqual([
        { kind: 'abort', serial: 'serial-1', message: { extras: { ai: { streamState: 'aborted' } } } },
      ]);
    });

    it('is published only once the stream has closed', async () => {
      await append(out, 'a');
      const closing = hold(streamAt(channel, 0), 'close');
      const ending = out.publish(end(), { ends: 't1' });
      await nextMacrotask();
      expect(closing.spy).toHaveBeenCalledTimes(1);
      expect(channel.publish).not.toHaveBeenCalled();
      closing.release();
      await ending;
      expect(channel.publish).toHaveBeenCalledTimes(1);
    });

    it('is just published when no stream is open under its key', async () => {
      await expect(out.publish(end(), { ends: 't1' })).resolves.toBe('serial-1');
      expect(channel.writes.map((w) => w.kind)).toEqual(['publish']);
    });

    it('closes only the stream it ends', async () => {
      await append(out, 'a', 't1');
      await append(out, 'x', 't2');
      await out.publish(end('t1'), { ends: 't1' });
      expect(streamAt(channel, 0).closed).toBe(true);
      expect(streamAt(channel, 1).closed).toBe(false);
    });

    it('forgets the key, so a later delta under it opens a new message', async () => {
      await append(out, 'a');
      await out.publish(end(), { ends: 't1' });
      await expect(append(out, 'b')).resolves.toBe('serial-3');
      expect(channel.writes.map((w) => w.kind)).toEqual(['open', 'update', 'close', 'publish', 'open']);
      await expect(out.flush()).resolves.toEqual({
        serial: 'serial-3',
        handoff: { streams: [{ key: 't1', serial: 'serial-3' }] },
      });
    });

    it('rejects with StreamedMessageFinalizeFailed when its stream could not be repaired, and is not published', async () => {
      const stillDown = new Ably.ErrorInfo('still down', 50000, 500);
      failNextStream(channel, stillDown);
      await append(out, 'a');
      await expect(out.publish(end(), { ends: 't1' })).rejects.toBeErrorInfo({
        code: ErrorCode.StreamedMessageFinalizeFailed,
        statusCode: 500,
        message: `${REPAIR_FAILED}: still down`,
        cause: { code: 50000 },
      });
      expect(channel.publish).not.toHaveBeenCalled();
    });

    it('logs a stream that could not be repaired once, with its key, serial and error', async () => {
      const { logger, logHandler } = spyLogger(LogLevel.Error);
      const logged = streamsOn(channel, { logger });
      failNextStream(channel, new Error('still down'));
      await append(logged, 'a');
      await rejectionOf(logged.publish(end(), { ends: 't1' }));
      await rejectionOf(logged.close());
      expect(logHandler).toHaveBeenCalledTimes(1);
      expect(logHandler).toHaveBeenCalledWith(
        expect.stringContaining('EventWriter.write(); a stream could not be repaired'),
        LogLevel.Error,
        expect.objectContaining({ key: 't1', serial: 'serial-1', error: 'still down' }),
      );
    });
  });

  describe('an event that opens a stream', () => {
    it('is just published when no stream is open under its key', async () => {
      await expect(out.publish(start(), { starts: 't1' })).resolves.toBe('serial-1');
      expect(channel.writes).toEqual([{ kind: 'publish', serial: 'serial-1', message: { name: NAME, data: start() } }]);
    });

    it('sets the message of a stream cut off before its end aborted, and closes the stream, before it is published', async () => {
      await append(out, 'cut');
      await expect(out.publish(start(), { starts: 't1' })).resolves.toBe('serial-2');
      expect(channel.writes.slice(1)).toEqual([
        { kind: 'update', serial: 'serial-1', message: { extras: { ai: { streamState: 'aborted' } } } },
        { kind: 'close', serial: 'serial-1' },
        { kind: 'publish', serial: 'serial-2', message: { name: NAME, data: start() } },
      ]);
    });

    it('is published only once the cut-off stream has closed', async () => {
      await append(out, 'cut');
      const closing = hold(streamAt(channel, 0), 'close');
      const starting = out.publish(start(), { starts: 't1' });
      await nextMacrotask();
      expect(closing.spy).toHaveBeenCalledTimes(1);
      expect(channel.publish).not.toHaveBeenCalled();
      closing.release();
      await starting;
      expect(channel.publish).toHaveBeenCalledTimes(1);
    });

    it('forgets the key, so the deltas after it open a message of their own', async () => {
      await append(out, 'cut');
      await out.publish(start(), { starts: 't1' });
      await expect(append(out, 'next')).resolves.toBe('serial-3');
      expect(channel.writes.map((w) => w.kind)).toEqual(['open', 'update', 'close', 'publish', 'open']);
      await expect(out.flush()).resolves.toEqual({
        serial: 'serial-3',
        handoff: { streams: [{ key: 't1', serial: 'serial-3' }] },
      });
    });

    it('closes only the stream under its key', async () => {
      await append(out, 'a', 't1');
      await append(out, 'x', 't2');
      await out.publish(start('t1'), { starts: 't1' });
      expect(streamAt(channel, 0).closed).toBe(true);
      expect(streamAt(channel, 1).closed).toBe(false);
    });

    it('rejects with StreamedMessageFinalizeFailed when the cut-off stream could not be repaired, and is not published', async () => {
      failNextStream(channel, new Ably.ErrorInfo('still down', 50000, 500));
      await append(out, 'cut');
      await expect(out.publish(start(), { starts: 't1' })).rejects.toBeErrorInfo({
        code: ErrorCode.StreamedMessageFinalizeFailed,
        statusCode: 500,
        message: `${REPAIR_FAILED}: still down`,
        cause: { code: 50000 },
      });
      expect(channel.publish).not.toHaveBeenCalled();
    });

    it('logs the stream it leaves without an end at warn, with its key and serial', async () => {
      const { logger, logHandler } = spyLogger(LogLevel.Warn);
      const logged = streamsOn(channel, { logger });
      await append(logged, 'cut');
      await logged.publish(start(), { starts: 't1' });
      expect(logHandler).toHaveBeenCalledWith(
        expect.stringContaining(
          'EventWriter.write(); stream left without its end, aborted as another starts under its key',
        ),
        LogLevel.Warn,
        expect.objectContaining({ key: 't1', serial: 'serial-1' }),
      );
    });
  });

  describe('an event kept off the channel', () => {
    it('writes nothing and resolves with no serial', async () => {
      await expect(out.skip('ping')).resolves.toBeUndefined();
      expect(channel.writes).toEqual([]);
      expect(out.lastPublishSerial).toBeUndefined();
    });

    it('takes its turn: it resolves once the writes called before it are made', async () => {
      const publishing = Promise.withResolvers<Ably.PublishResult>();
      channel.publish.mockReturnValueOnce(publishing.promise);
      const published = out.publish(note('n'));
      const skipped = out.skip('ping');
      expect(await isSettled(skipped)).toBe(false);
      publishing.resolve({ serials: ['serial-1'] });
      await expect(published).resolves.toBe('serial-1');
      await expect(skipped).resolves.toBeUndefined();
    });

    it('rejects with StreamClosed once closed', async () => {
      await out.close();
      await expect(out.skip('ping')).rejects.toBeErrorInfoWithCode(ErrorCode.StreamClosed);
    });

    it('rejects with OperationCancelled once aborted', async () => {
      out.abort();
      await expect(out.skip('ping')).rejects.toBeErrorInfoWithCode(ErrorCode.OperationCancelled);
    });

    it('rejects with the failure that stopped the streams', async () => {
      const refusal = channelError();
      channel.publish.mockRejectedValueOnce(refusal);
      await expect(out.publish(note('n'))).rejects.toBe(refusal);
      await expect(out.skip('ping')).rejects.toBe(refusal);
    });
  });

  describe('the order of writes', () => {
    it('is the order they were called in, whether or not each is awaited', async () => {
      const first = Promise.withResolvers<Ably.PublishResult>();
      channel.publish.mockReturnValueOnce(first.promise);
      const one = out.publish(note('one'));
      const two = out.publish(note('two'));
      await nextMacrotask();
      expect(channel.publish).toHaveBeenCalledTimes(1);
      first.resolve({ serials: ['first'] });
      await expect(one).resolves.toBe('first');
      await expect(two).resolves.toBe('serial-1');
      expect(channel.publish).toHaveBeenCalledTimes(2);
    });

    it('patches a delta called before the open of its stream has landed', async () => {
      const writes = [append(out, 'Hel'), append(out, 'lo'), out.publish(end(), { ends: 't1' })];
      await expect(Promise.all(writes)).resolves.toEqual(['serial-1', 'serial-1', 'serial-2']);
      expect(channel.writes.map((w) => [w.kind, w.serial])).toEqual([
        ['open', 'serial-1'],
        ['patch', 'serial-1'],
        ['update', 'serial-1'],
        ['close', 'serial-1'],
        ['publish', 'serial-2'],
      ]);
    });
  });

  describe('an event of an unknown type', () => {
    it('is refused at the call with an InvalidArgument that names the type and the operation, writing nothing', async () => {
      const { logger } = spyLogger(LogLevel.Silent);
      expect(() => {
        void makeWrite(knownNote, out, { type: 'not-an-event' }, 'write event', logger);
      }).toThrowErrorInfo({
        code: ErrorCode.InvalidArgument,
        statusCode: 400,
        message: "unable to write event; unknown type 'not-an-event'",
      });
      await out.flush();
      expect(channel.writes).toEqual([]);
    });

    it('is logged at error with its type', () => {
      const { logger, logHandler } = spyLogger(LogLevel.Error);
      expect(() => {
        void makeWrite(knownNote, out, { type: 'not-an-event' }, 'pipe', logger);
      }).toThrow();
      expect(logHandler).toHaveBeenCalledTimes(1);
      expect(logHandler).toHaveBeenCalledWith(
        expect.stringContaining('makeWrite(); unknown event type'),
        LogLevel.Error,
        {
          operation: 'pipe',
          type: 'not-an-event',
        },
      );
    });

    it('leaves an event of a known type to the write the provider made', async () => {
      const { logger } = spyLogger(LogLevel.Silent);
      await expect(makeWrite(knownNote, out, note('n'), 'pipe', logger)).resolves.toBe('serial-1');
    });
  });

  describe('a failure to get a write onto the channel', () => {
    it('stops the streams: later writes are not made, and they and flush reject with the same error', async () => {
      const refusal = channelError();
      channel.publish.mockRejectedValueOnce(refusal);
      const failed = rejectionOf(out.publish(note('one')));
      const behind = rejectionOf(out.publish(note('two')));
      expect(await failed).toBe(refusal);
      expect(await behind).toBe(refusal);
      await expect(append(out, 'a')).rejects.toBe(refusal);
      await expect(out.flush()).rejects.toBe(refusal);
      expect(channel.publish).toHaveBeenCalledTimes(1);
      expect(channel.newMessageStream).not.toHaveBeenCalled();
    });

    it('names the error that stopped them, and nothing while they run', async () => {
      const refusal = channelError();
      await out.publish(note('one'));
      expect(out.stopped).toBeUndefined();

      channel.publish.mockRejectedValueOnce(refusal);
      await rejectionOf(out.publish(note('two')));
      expect(out.stopped).toBe(refusal);
    });

    it('passes on the capability error the channel threw, under Ably’s own code', async () => {
      const refusal = new Ably.ErrorInfo('operation not permitted with provided capability', 40160, 401);
      channel.publish.mockRejectedValueOnce(refusal);
      const failed = await rejectionOf(out.publish(note('n')));
      expect(failed).toBe(refusal);
      expect(failed).toBeErrorInfoWithCode(ErrorCode.InsufficientCapability);
    });

    it('still lets close settle and let go of the streams held, then rejects with the same error', async () => {
      await append(out, 'a');
      const refusal = channelError();
      channel.publish.mockRejectedValueOnce(refusal);
      await expect(out.publish(note('n'))).rejects.toBe(refusal);
      await expect(out.close()).rejects.toBe(refusal);
      expect(streamAt(channel, 0).closed).toBe(true);
    });

    it('is logged once, with no event content', async () => {
      const { logger, logHandler } = spyLogger(LogLevel.Error);
      const logged = streamsOn(channel, { logger });
      channel.publish.mockRejectedValueOnce(channelError());
      await rejectionOf(logged.publish(note('secret')));
      await rejectionOf(logged.publish(note('secret')));
      await rejectionOf(logged.flush());
      await rejectionOf(logged.close());
      expect(logHandler).toHaveBeenCalledTimes(1);
      expect(logHandler).toHaveBeenCalledWith(
        expect.stringContaining('EventWriter.write(); failed, the writer has stopped'),
        LogLevel.Error,
        { component: 'EventWriter', adapter: NAME, error: 'channel refused' },
      );
      expect(JSON.stringify(logHandler.mock.calls)).not.toContain('secret');
    });
  });

  describe('flush', () => {
    it('resolves with no serial and an empty handoff when nothing was written', async () => {
      await expect(out.flush()).resolves.toEqual({ serial: undefined, handoff: { streams: [] } });
    });

    it('resolves with the serial the last write landed on, and the streams left open', async () => {
      await append(out, 'a', 't1');
      await append(out, 'x', 't2');
      await out.publish(note('n'));
      await append(out, 'b', 't1');
      await expect(out.flush()).resolves.toEqual({
        serial: 'serial-1',
        handoff: {
          streams: [
            { key: 't1', serial: 'serial-1' },
            { key: 't2', serial: 'serial-2' },
          ],
        },
      });
    });

    it('waits for the writes called before it', async () => {
      const publishing = Promise.withResolvers<Ably.PublishResult>();
      channel.publish.mockReturnValueOnce(publishing.promise);
      const written = out.publish(note('n'));
      const flushed = out.flush();
      await expect(isSettled(flushed)).resolves.toBe(false);
      publishing.resolve({ serials: ['landed'] });
      await expect(flushed).resolves.toEqual({ serial: 'landed', handoff: { streams: [] } });
      await written;
    });

    it('waits for every open stream to flush, and leaves them open', async () => {
      await append(out, 'a');
      const flushing = hold(streamAt(channel, 0), 'flush');
      const flushed = out.flush();
      await expect(isSettled(flushed)).resolves.toBe(false);
      flushing.release();
      await flushed;
      expect(streamAt(channel, 0).closed).toBe(false);
      await append(out, 'b');
      expect(streamAt(channel, 0).message.data).toEqual(delta('ab'));
    });

    it('makes the writes called after it once it settles', async () => {
      await append(out, 'a');
      const flushing = hold(streamAt(channel, 0), 'flush');
      const flushed = out.flush();
      const later = out.publish(note('later'));
      await nextMacrotask();
      expect(channel.publish).not.toHaveBeenCalled();
      flushing.release();
      await flushed;
      await expect(later).resolves.toBe('serial-2');
    });

    it('rejects with StreamedMessageFinalizeFailed, the stream error as cause, when a stream could not be repaired', async () => {
      failNextStream(channel, new Ably.ErrorInfo('still down', 50000, 500));
      await append(out, 'a');
      const unrepaired = await rejectionOf(out.flush());
      expect(unrepaired).toBeErrorInfo({
        code: ErrorCode.StreamedMessageFinalizeFailed,
        statusCode: 500,
        message: `${REPAIR_FAILED}: still down`,
        cause: { code: 50000 },
      });
      await expect(append(out, 'b')).rejects.toBe(unrepaired);
    });

    it('carries no cause for a stream failure that is not an ErrorInfo', async () => {
      failNextStream(channel, new Error('still down'));
      await append(out, 'a');
      const unrepaired = await rejectionOf(out.flush());
      expect(unrepaired).toBeErrorInfoWithCode(ErrorCode.StreamedMessageFinalizeFailed);
      // CAST: asserted to be an ErrorInfo above.
      expect((unrepaired as Ably.ErrorInfo).cause).toBeUndefined();
    });

    it('logs a stream that could not be repaired once, with its key, serial and error', async () => {
      const { logger, logHandler } = spyLogger(LogLevel.Error);
      const logged = streamsOn(channel, { logger });
      failNextStream(channel, new Error('still down'));
      await append(logged, 'a');
      await rejectionOf(logged.flush());
      expect(logHandler).toHaveBeenCalledTimes(1);
      expect(logHandler).toHaveBeenCalledWith(
        expect.stringContaining('EventWriter.flush(); a stream could not be repaired'),
        LogLevel.Error,
        { component: 'EventWriter', adapter: NAME, key: 't1', serial: 'serial-1', error: 'still down' },
      );
    });

    it('settles as close does once close has been called', async () => {
      await append(out, 'a');
      const closed = out.close();
      await expect(out.flush()).resolves.toEqual(await closed);
      expect(vi.spyOn(streamAt(channel, 0), 'flush')).not.toHaveBeenCalled();
    });
  });

  describe('close', () => {
    it('closes each stream it holds with no message, publishes nothing, and names them in the handoff', async () => {
      await out.publish(note('n'));
      await append(out, 'a', 't1');
      await append(out, 'x', 't2');
      const written = channel.writes.length;
      await expect(out.close()).resolves.toEqual({
        serial: 'serial-3',
        handoff: {
          streams: [
            { key: 't1', serial: 'serial-2' },
            { key: 't2', serial: 'serial-3' },
          ],
        },
      });
      expect(channel.writes.slice(written)).toEqual([
        { kind: 'close', serial: 'serial-2' },
        { kind: 'close', serial: 'serial-3' },
      ]);
      expect(vi.spyOn(streamAt(channel, 0), 'close')).toHaveBeenCalledWith();
    });

    it('resolves when nothing was written', async () => {
      await expect(out.close()).resolves.toEqual({ serial: undefined, handoff: { streams: [] } });
    });

    it('makes the writes called before it first', async () => {
      const writes = [append(out, 'a'), append(out, 'b')];
      await expect(out.close()).resolves.toEqual({
        serial: 'serial-1',
        handoff: { streams: [{ key: 't1', serial: 'serial-1' }] },
      });
      await Promise.all(writes);
      expect(channel.writes.map((w) => w.kind)).toEqual(['open', 'patch', 'close']);
    });

    it('settles a second call as the first did, closing nothing again', async () => {
      await append(out, 'a');
      const closed = await out.close();
      await expect(out.close()).resolves.toBe(closed);
      expect(vi.spyOn(streamAt(channel, 0), 'close')).toHaveBeenCalledTimes(1);
    });

    it('settles a second call as the first did when the first failed', async () => {
      failNextStream(channel, channelError());
      await append(out, 'a');
      const unrepaired = await rejectionOf(out.close());
      expect(unrepaired).toBeErrorInfo({
        code: ErrorCode.StreamedMessageFinalizeFailed,
        message: `${REPAIR_FAILED}: channel refused`,
        cause: { code: 50000 },
      });
      await expect(out.close()).rejects.toBe(unrepaired);
    });

    it('rejects a later write with StreamClosed, writing nothing', async () => {
      await out.close();
      await expect(out.publish(note('n'))).rejects.toBeErrorInfo({
        code: ErrorCode.StreamClosed,
        statusCode: 400,
        message: 'unable to write; the writer is closed',
      });
      await expect(append(out, 'a')).rejects.toBeErrorInfoWithCode(ErrorCode.StreamClosed);
      expect(channel.writes).toEqual([]);
    });

    it('logs a write it refuses at error', async () => {
      const { logger, logHandler } = spyLogger(LogLevel.Error);
      const logged = streamsOn(channel, { logger });
      await logged.close();
      await rejectionOf(logged.publish(note('n')));
      expect(logHandler).toHaveBeenCalledTimes(1);
      expect(logHandler).toHaveBeenCalledWith(
        expect.stringContaining('EventWriter.write(); the writer is closed'),
        LogLevel.Error,
        { component: 'EventWriter', adapter: NAME },
      );
    });
  });

  describe('a pipe’s close', () => {
    it('sets the message of each stream still open aborted, closes it, and names none in the handoff', async () => {
      await append(out, 'a', 't1');
      await append(out, 'x', 't2');
      const written = channel.writes.length;
      await expect(out.closeAborting()).resolves.toEqual({ serial: 'serial-2', handoff: { streams: [] } });
      const aborted = { extras: { ai: { streamState: 'aborted' } } };
      expect(channel.writes.slice(written)).toEqual([
        { kind: 'update', serial: 'serial-1', message: aborted },
        { kind: 'close', serial: 'serial-1' },
        { kind: 'update', serial: 'serial-2', message: aborted },
        { kind: 'close', serial: 'serial-2' },
      ]);
    });

    it('writes nothing when every stream has ended', async () => {
      await append(out, 'a');
      await out.publish(end(), { ends: 't1' });
      const written = channel.writes.length;
      await out.closeAborting();
      expect(channel.writes.slice(written)).toEqual([]);
    });

    it('logs the streams it gives up at warn, with their serials', async () => {
      const { logger, logHandler } = spyLogger(LogLevel.Warn);
      const logged = streamsOn(channel, { logger });
      await append(logged, 'cut');
      await logged.closeAborting();
      expect(logHandler).toHaveBeenCalledWith(
        expect.stringContaining('EventWriter.close(); streams left without their end, aborted'),
        LogLevel.Warn,
        expect.objectContaining({ serials: ['serial-1'] }),
      );
    });

    it('sets a stream that could not be repaired aborted with its abort message, and rejects', async () => {
      failNextStream(channel, new Ably.ErrorInfo('still down', 50000, 500));
      await append(out, 'a');
      await expect(out.closeAborting()).rejects.toBeErrorInfo({ code: ErrorCode.StreamedMessageFinalizeFailed });
      expect(channel.writes.at(-1)).toEqual({
        kind: 'abort',
        serial: 'serial-1',
        message: { extras: { ai: { streamState: 'aborted' } } },
      });
    });

    it('refuses a later write with StreamClosed, as close does', async () => {
      await out.closeAborting();
      await expect(out.publish(note('late'))).rejects.toBeErrorInfo({ code: ErrorCode.StreamClosed });
    });
  });

  describe('abort', () => {
    it('aborts every stream it holds with no message, so each stays streaming, and does it once', async () => {
      await append(out, 'a', 't1');
      await append(out, 'x', 't2');
      out.abort();
      out.abort();
      expect(channel.writes.slice(2)).toEqual([
        { kind: 'abort', serial: 'serial-1' },
        { kind: 'abort', serial: 'serial-2' },
      ]);
      expect(channel.streams.map((s) => s.closed)).toEqual([false, false]);
    });

    it('rejects every later write, flush and close with OperationCancelled, sending nothing', async () => {
      await append(out, 'a');
      out.abort();
      await expect(append(out, 'b')).rejects.toBeErrorInfo({
        code: ErrorCode.OperationCancelled,
        statusCode: 400,
        message: 'unable to use writer; the writer was aborted',
      });
      await expect(out.publish(note('n'))).rejects.toBeErrorInfoWithCode(ErrorCode.OperationCancelled);
      await expect(out.flush()).rejects.toBeErrorInfo({
        code: ErrorCode.OperationCancelled,
        message: 'unable to use writer; the writer was aborted',
      });
      await expect(out.close()).rejects.toBeErrorInfo({
        code: ErrorCode.OperationCancelled,
        message: 'unable to use writer; the writer was aborted',
      });
      await expect(out.publish(note('n'))).rejects.toBeErrorInfoWithCode(ErrorCode.OperationCancelled);
      expect(streamAt(channel, 0).patchCalls).toEqual([]);
      expect(channel.publish).not.toHaveBeenCalled();
    });

    it('rejects a write in flight at once, and makes none of the writes called behind it', async () => {
      const publishing = Promise.withResolvers<Ably.PublishResult>();
      channel.publish.mockReturnValueOnce(publishing.promise);
      const inFlight = rejectionOf(out.publish(note('one')));
      const behind = rejectionOf(out.publish(note('two')));
      const flushed = rejectionOf(out.flush());
      await nextMacrotask();
      out.abort();
      expect(await inFlight).toBeErrorInfoWithCode(ErrorCode.OperationCancelled);
      expect(await behind).toBeErrorInfoWithCode(ErrorCode.OperationCancelled);
      expect(await flushed).toBeErrorInfoWithCode(ErrorCode.OperationCancelled);
      publishing.resolve({ serials: ['landed'] });
      await nextMacrotask();
      expect(channel.publish).toHaveBeenCalledTimes(1);
    });

    it('rejects a flush in progress with OperationCancelled, and reports no failed repair for it', async () => {
      const { logger, logHandler } = spyLogger(LogLevel.Error);
      const logged = streamsOn(channel, { logger });
      await append(logged, 'a');
      const flushing = hold(streamAt(channel, 0), 'flush');
      const flushed = rejectionOf(logged.flush());
      await nextMacrotask();
      logged.abort();
      flushing.fail(new Error('stream aborted'));
      expect(await flushed).toBeErrorInfoWithCode(ErrorCode.OperationCancelled);
      await nextMacrotask();
      expect(streamAt(channel, 0).aborted).toBe(true);
      expect(logHandler).not.toHaveBeenCalled();
    });

    it.each([
      [
        'resolves',
        (closing: { release: () => void }) => {
          closing.release();
        },
      ],
      [
        'rejects',
        (closing: { fail: (error: Error) => void }) => {
          closing.fail(new Error('stream aborted'));
        },
      ],
    ])('publishes no end event when the close of its stream was in flight and %s', async (_what, settle) => {
      await append(out, 'a');
      const closing = hold(streamAt(channel, 0), 'close');
      const ending = rejectionOf(out.publish(end(), { ends: 't1' }));
      await nextMacrotask();
      out.abort();
      settle(closing);
      expect(await ending).toBeErrorInfoWithCode(ErrorCode.OperationCancelled);
      await nextMacrotask();
      expect(channel.publish).not.toHaveBeenCalled();
    });

    it('aborts a stream whose open was in flight once it lands', async () => {
      const elsewhere = createMockChannel();
      const opened = await elsewhere.newMessageStream({ name: NAME, data: delta('a') });
      const opening = Promise.withResolvers<Ably.MessageStream>();
      channel.newMessageStream.mockReturnValueOnce(opening.promise);
      const writing = rejectionOf(append(out, 'a'));
      await nextMacrotask();
      out.abort();
      opening.resolve(opened);
      expect(await writing).toBeErrorInfoWithCode(ErrorCode.OperationCancelled);
      await nextMacrotask();
      expect(streamAt(elsewhere, 0).aborted).toBe(true);
    });

    it('goes on rejecting with the failure that stopped the streams before it', async () => {
      const refusal = channelError();
      channel.publish.mockRejectedValueOnce(refusal);
      await expect(out.publish(note('one'))).rejects.toBe(refusal);
      out.abort();
      await expect(out.publish(note('two'))).rejects.toBe(refusal);
      await expect(out.flush()).rejects.toBe(refusal);
      await expect(out.close()).rejects.toBe(refusal);
    });

    it('leaves a close that has resolved resolved, and a flush after it', async () => {
      await append(out, 'a');
      const closed = await out.close();
      out.abort();
      await expect(out.close()).resolves.toBe(closed);
      await expect(out.flush()).resolves.toBe(closed);
    });

    it('outranks a close for a later write, which rejects with OperationCancelled', async () => {
      await out.close();
      out.abort();
      await expect(out.publish(note('n'))).rejects.toBeErrorInfoWithCode(ErrorCode.OperationCancelled);
    });
  });

  describe('a handoff', () => {
    it('is refused with InvalidArgument when it is not one an adapter gave out', () => {
      const refused: [unknown, string][] = [
        // eslint-disable-next-line unicorn/no-null -- JSON read back can be null
        [null, 'the handoff has no streams array'],
        [{}, 'the handoff has no streams array'],
        [{ streams: 'serial-1' }, 'the handoff has no streams array'],
        // eslint-disable-next-line unicorn/no-null -- JSON read back can hold null
        [{ streams: [null] }, 'each stream in the handoff needs a key of its own and a serial'],
        [{ streams: [{ key: 't1' }] }, 'each stream in the handoff needs a key of its own and a serial'],
        [{ streams: [{ key: 't1', serial: '' }] }, 'each stream in the handoff needs a key of its own and a serial'],
        [
          {
            streams: [
              { key: 't1', serial: 'a' },
              { key: 't1', serial: 'b' },
            ],
          },
          'each stream in the handoff needs a key of its own and a serial',
        ],
      ];
      for (const [handoff, reason] of refused) {
        expect(() =>
          // CAST: a handoff of the wrong shape, as stored JSON can be.
          streamsOn(channel, { handoff: handoff as MessageStreamsOptions['handoff'] }),
        ).toThrowErrorInfo({
          code: ErrorCode.InvalidArgument,
          statusCode: 400,
          message: `unable to adopt writer; ${reason}`,
        });
      }
    });

    it('is refused with InvalidArgument when it names a stream and the channel cannot read a message', () => {
      expect(() =>
        streamsOn(unreadable(channel), { handoff: { streams: [{ key: 't1', serial: 'serial-1' }] } }),
      ).toThrowErrorInfo({
        code: ErrorCode.InvalidArgument,
        message: 'unable to adopt writer; the channel has no getMessage, so it cannot read an adopted message back',
      });
    });

    it('needs no getMessage when it names no stream', async () => {
      const carried = streamsOn(unreadable(channel), { handoff: { streams: [] } });
      await expect(append(carried, 'a')).resolves.toBe('serial-1');
    });

    it('touches nothing until one of its streams is written to, and is named in the next handoff', async () => {
      const carried = await adopting(channel);
      await expect(carried.flush()).resolves.toEqual({
        serial: undefined,
        handoff: { streams: [{ key: 't1', serial: 'serial-1' }] },
      });
      expect(channel.getMessage).not.toHaveBeenCalled();
      expect(channel.writes).toEqual([]);
    });

    it('has its stream read back and adopted at its first delta, which patches the same message', async () => {
      const carried = await adopting(channel);
      await expect(append(carried, 'lo')).resolves.toBe('serial-1');
      expect(channel.getMessage).toHaveBeenCalledWith('serial-1');
      expect(channel.writes.map((w) => [w.kind, w.serial])).toEqual([
        ['adopt', 'serial-1'],
        ['patch', 'serial-1'],
      ]);
      expect(streamAt(channel, 1).message.data).toEqual(delta('Hello'));
      expect(carried.lastPublishSerial).toBeUndefined();
    });

    it('has its stream read back once, and later deltas patch the adopted stream', async () => {
      const carried = await adopting(channel);
      await append(carried, 'l');
      await append(carried, 'o');
      expect(channel.getMessage).toHaveBeenCalledTimes(1);
      expect(streamAt(channel, 1).patchCalls).toHaveLength(2);
      await expect(carried.close()).resolves.toEqual({
        serial: 'serial-1',
        handoff: { streams: [{ key: 't1', serial: 'serial-1' }] },
      });
    });

    it('works stored as JSON and read back', async () => {
      await append(out, 'Hel');
      const { handoff } = await out.close();
      // CAST: JSON.parse returns any; the handoff is plain JSON by contract.
      // eslint-disable-next-line unicorn/prefer-structured-clone -- the case under test is a handoff stored as JSON text
      const stored = JSON.parse(JSON.stringify(handoff)) as MessageStreamsOptions['handoff'];
      const carried = streamsOn(channel, { handoff: stored });
      await append(carried, 'lo');
      await expect(carried.publish(end(), { ends: 't1' })).resolves.toBe('serial-2');
      await expect(carried.close()).resolves.toEqual({ serial: 'serial-2', handoff: { streams: [] } });
      expect(streamAt(channel, 1).message.data).toEqual(delta('Hello'));
    });

    it('accepts a channel whose adoptMessageStream returns a promise', async () => {
      const adopt = channel.adoptMessageStream.getMockImplementation();
      if (adopt === undefined) throw new Error('the mock has no implementation');
      const carried = await adopting(channel, {
        ...channel,
        adoptMessageStream: async (message) => {
          await nextMacrotask();
          return adopt(message);
        },
      });
      await append(carried, 'lo');
      expect(streamAt(channel, 1).message.data).toEqual(delta('Hello'));
    });

    it('has an adopted stream set complete and closed by the event that ends it, before that event is published', async () => {
      const carried = await adopting(channel);
      await append(carried, 'lo');
      await carried.publish(end(), { ends: 't1' });
      expect(channel.writes.map((w) => [w.kind, w.serial])).toEqual([
        ['adopt', 'serial-1'],
        ['patch', 'serial-1'],
        ['update', 'serial-1'],
        ['close', 'serial-1'],
        ['publish', 'serial-2'],
      ]);
      await expect(carried.flush()).resolves.toEqual({ serial: 'serial-2', handoff: { streams: [] } });
    });

    it('has a stream read back and set complete when the event that ends it comes first', async () => {
      const carried = await adopting(channel);
      await carried.publish(end(), { ends: 't1' });
      expect(channel.getMessage).toHaveBeenCalledExactlyOnceWith('serial-1');
      expect(channel.writes.map((w) => [w.kind, w.serial])).toEqual([
        ['adopt', 'serial-1'],
        ['update', 'serial-1'],
        ['close', 'serial-1'],
        ['publish', 'serial-2'],
      ]);
      expect(streamStateOf(streamAt(channel, 1).message)).toBe('complete');
      await expect(carried.flush()).resolves.toEqual({ serial: 'serial-2', handoff: { streams: [] } });
    });

    it('has a stream read back and set aborted when an event opens a new one under its key', async () => {
      const carried = await adopting(channel);
      await carried.publish(start(), { starts: 't1' });
      await expect(append(carried, 'next')).resolves.toBe('serial-3');
      expect(streamStateOf(streamAt(channel, 1).message)).toBe('aborted');
      expect(channel.writes.map((w) => [w.kind, w.serial])).toEqual([
        ['adopt', 'serial-1'],
        ['update', 'serial-1'],
        ['close', 'serial-1'],
        ['publish', 'serial-2'],
        ['open', 'serial-3'],
      ]);
      await expect(carried.flush()).resolves.toEqual({
        serial: 'serial-3',
        handoff: { streams: [{ key: 't1', serial: 'serial-3' }] },
      });
    });

    it("stops the streams with the channel's error when the message cannot be read back", async () => {
      const carried = await adopting(channel);
      const refusal = channelError();
      channel.getMessage.mockRejectedValueOnce(refusal);
      await expect(append(carried, 'lo')).rejects.toBe(refusal);
      await expect(carried.flush()).rejects.toBe(refusal);
      expect(channel.adoptMessageStream).not.toHaveBeenCalled();
    });

    it("stops the streams with the channel's error when the message cannot be adopted", async () => {
      const carried = await adopting(channel);
      const refusal = channelError();
      channel.adoptMessageStream.mockImplementationOnce(() => {
        throw refusal;
      });
      await expect(append(carried, 'lo')).rejects.toBe(refusal);
    });

    it('adopts nothing when the streams are aborted while the read is in flight', async () => {
      const carried = await adopting(channel);
      const read = Promise.withResolvers<Ably.Message>();
      channel.getMessage.mockReturnValueOnce(read.promise);
      const writing = rejectionOf(append(carried, 'lo'));
      await nextMacrotask();
      carried.abort();
      read.resolve({ serial: 'serial-1', name: NAME, data: delta('Hel') });
      expect(await writing).toBeErrorInfoWithCode(ErrorCode.OperationCancelled);
      await nextMacrotask();
      expect(channel.adoptMessageStream).not.toHaveBeenCalled();
    });

    it('aborts a stream whose adoption was in flight, and patches nothing', async () => {
      const adopt = channel.adoptMessageStream.getMockImplementation();
      if (adopt === undefined) throw new Error('the mock has no implementation');
      const gate = Promise.withResolvers<boolean>();
      const carried = await adopting(channel, {
        ...channel,
        adoptMessageStream: async (message) => {
          await gate.promise;
          return adopt(message);
        },
      });
      const writing = rejectionOf(append(carried, 'lo'));
      await nextMacrotask();
      carried.abort();
      gate.resolve(true);
      expect(await writing).toBeErrorInfoWithCode(ErrorCode.OperationCancelled);
      await nextMacrotask();
      expect(channel.streams.flatMap((s) => s.patchCalls)).toEqual([]);
      expect(channel.streams.at(-1)?.aborted).toBe(true);
    });

    it('is what carries a stream on: without it, a later delta opens a new message', async () => {
      await append(out, 'Hel');
      await out.close();
      const fresh = streamsOn(channel);
      await expect(append(fresh, 'lo')).resolves.toBe('serial-2');
      expect(channel.getMessage).not.toHaveBeenCalled();
    });
  });

  describe('logging', () => {
    it('logs each call at trace under the writer method it serves', async () => {
      const { logger, messages } = recordingLogger(LogLevel.Trace);
      const logged = streamsOn(channel, { logger });
      await logged.publish(note('n'));
      await append(logged, 'a');
      await logged.flush();
      await logged.close();
      logged.abort();
      expect(messages.filter((message) => /^EventWriter\.\w+\(\);$/.test(message))).toEqual([
        'EventWriter.write();',
        'EventWriter.write();',
        'EventWriter.flush();',
        'EventWriter.close();',
        'EventWriter.abort();',
      ]);
    });
  });
});
