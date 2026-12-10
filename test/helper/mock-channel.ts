/** A mock of the channel operations the agent adapter writes through. */

import type * as Ably from '@ably/pubsub-core';
import { type Mock, vi } from 'vitest';

import type { ChannelWriter } from '../../src/core/agent/index.js';

/** One write the mock channel received, in the order the adapter made it. */
export type MockWrite =
  | { kind: 'publish'; serial: string; message: Ably.Message }
  | { kind: 'open'; serial: string; message: Ably.Message }
  | { kind: 'adopt'; serial: string; message: Ably.Message }
  | { kind: 'patch'; serial: string; message: Ably.Message }
  | { kind: 'close'; serial: string }
  | { kind: 'abort'; serial: string };

/** A fake Pub/Sub message stream: it records its patches and applies each append to its message. */
export interface MockMessageStream extends Ably.MessageStream {
  /** Every message `patch` received, in order. */
  patchCalls: Ably.Message[];
  /** Whether `close` was called. */
  closed: boolean;
  /** Whether `abort` was called. */
  aborted: boolean;
  /**
   * Make the stream's `flush` and `close` reject with `error` from now on, as
   * a stream does once a write failed and its repair failed too.
   */
  failWith(error: Error): void;
}

/** The mock channel a test drives and asserts on. It satisfies {@link ChannelWriter}. */
export interface MockChannel extends ChannelWriter {
  /** Records the message and resolves with a deterministic serial (`serial-<n>`). */
  publish: Mock<(message: Ably.Message) => Promise<Ably.PublishResult>>;
  /** Records the message, gives it the next serial (`serial-<n>`) and resolves with a {@link MockMessageStream} over it. */
  newMessageStream: Mock<(message: Ably.Message) => Promise<Ably.MessageStream>>;
  /** Returns a {@link MockMessageStream} over the message it is given. */
  adoptMessageStream: Mock<(message: Ably.Message) => Ably.MessageStream>;
  /** Reads a stream's message back as the channel would hold it, every append applied. */
  getMessage: Mock<(serial: string) => Promise<Ably.Message>>;
  /** Every message `publish` received, in order. */
  publishCalls: Ably.Message[];
  /** Every stream opened or adopted, in order. */
  streams: MockMessageStream[];
  /** Every write, in the order the adapter made it. */
  writes: MockWrite[];
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

/**
 * Apply the appends of a patch to a message's `data`. The mock handles the
 * one shape an adapter writes: an append to a string at a top-level or nested
 * JSON Pointer path.
 * @param data - The message's data.
 * @param patch - The patch message.
 * @returns The data with the appends applied.
 */
const applyAppends = (data: unknown, patch: Ably.Message): unknown => {
  const next: unknown = structuredClone(data);
  for (const operation of patch.patches?.data ?? []) {
    const segments = (operation.path ?? '').split('/').slice(1);
    const last = segments.pop();
    let target: unknown = next;
    for (const segment of segments) target = isRecord(target) ? target[segment] : undefined;
    if (operation.op !== 'append' || last === undefined || !isRecord(target) || typeof target[last] !== 'string') {
      throw new Error(`mock channel cannot apply ${operation.op} at ${String(operation.path)}`);
    }
    target[last] += String(operation.data);
  }
  return next;
};

/**
 * Build a mock channel that records every publish and every message stream.
 * @returns The mock.
 */
export const createMockChannel = (): MockChannel => {
  let serials = 0;
  const nextSerial = (): string => {
    serials += 1;
    return `serial-${String(serials)}`;
  };

  const streamOver = (serial: string, initial: Ably.Message): MockMessageStream => {
    let current: Ably.Message = { ...initial, serial };
    let failure: Error | undefined;
    // eslint-disable-next-line @typescript-eslint/require-await -- mock rejects or resolves at once
    const settle = async (): Promise<void> => {
      if (stream.aborted) throw new Error('stream aborted');
      if (failure !== undefined) throw failure;
    };
    const unsupported = (): never => {
      throw new Error('the mock message stream supports patch only');
    };
    const stream: MockMessageStream = {
      serial,
      get message() {
        return current;
      },
      patchCalls: [],
      closed: false,
      aborted: false,
      append: unsupported,
      update: unsupported,
      delete: unsupported,
      patch: vi.fn((patch: Ably.Message) => {
        // CAST: Ably types data as any; the mock applies the appends to it.
        current = { ...current, data: applyAppends(current.data as unknown, patch) };
        stream.patchCalls.push(patch);
        mock.writes.push({ kind: 'patch', serial, message: patch });
      }),
      flush: vi.fn(settle),
      close: vi.fn(async () => {
        stream.closed = true;
        mock.writes.push({ kind: 'close', serial });
        await settle();
      }),
      abort: vi.fn(() => {
        stream.aborted = true;
        mock.writes.push({ kind: 'abort', serial });
      }),
      failWith: (error) => {
        failure = error;
      },
    };
    mock.streams.push(stream);
    return stream;
  };

  const mock: MockChannel = {
    publishCalls: [],
    streams: [],
    writes: [],
    // eslint-disable-next-line @typescript-eslint/require-await -- mock returns a resolved promise
    publish: vi.fn(async (message: Ably.Message): Promise<Ably.PublishResult> => {
      const serial = nextSerial();
      mock.publishCalls.push(message);
      mock.writes.push({ kind: 'publish', serial, message });
      return { serials: [serial] };
    }),
    // eslint-disable-next-line @typescript-eslint/require-await -- mock returns a resolved promise
    newMessageStream: vi.fn(async (message: Ably.Message): Promise<Ably.MessageStream> => {
      const serial = nextSerial();
      mock.writes.push({ kind: 'open', serial, message });
      return streamOver(serial, message);
    }),
    adoptMessageStream: vi.fn((message: Ably.Message): Ably.MessageStream => {
      const serial = message.serial ?? '';
      mock.writes.push({ kind: 'adopt', serial, message });
      return streamOver(serial, message);
    }),
    // eslint-disable-next-line @typescript-eslint/require-await -- mock returns a resolved promise
    getMessage: vi.fn(async (serial: string): Promise<Ably.Message> => {
      const stream = mock.streams.findLast((s) => s.serial === serial);
      if (stream === undefined) throw new Error(`no message ${serial}`);
      return stream.message;
    }),
  };
  return mock;
};

/**
 * The message stream the mock channel opened or adopted at `index`.
 * @param channel - The mock channel.
 * @param index - The stream's position, in the order they were opened or adopted.
 * @returns The stream.
 */
export const streamAt = (channel: MockChannel, index: number): MockMessageStream => {
  const stream = channel.streams[index];
  if (stream === undefined) throw new Error(`no stream at ${String(index)}`);
  return stream;
};

/**
 * Make the next stream the channel opens fail its flush and close with
 * `error`, as a stream does once a write failed and its repair failed too.
 * @param channel - The mock channel.
 * @param error - What the stream rejects with.
 */
export const failNextStream = (channel: MockChannel, error: Error): void => {
  const open = channel.newMessageStream.getMockImplementation();
  if (open === undefined) throw new Error('the mock has no implementation');
  channel.newMessageStream.mockImplementationOnce(async (message) => {
    const stream = await open(message);
    channel.streams.at(-1)?.failWith(error);
    return stream;
  });
};

/**
 * The `extras.headers` a recorded message carries.
 * @param message - A message the mock channel recorded.
 * @returns Its `extras.headers`, or `undefined` when it has none.
 */
export const headersOf = (message: Ably.Message): unknown =>
  // CAST: Ably types `extras` as `any`; the test reads one key off it.
  (message.extras as { headers?: unknown } | undefined)?.headers;
