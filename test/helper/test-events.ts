/**
 * A small provider for adapter tests: one streamed type with the events that
 * start and end it, a discrete type, a type published ephemeral and a type
 * kept off the channel. It belongs to no real provider, so what a test
 * asserts is the adapter's behaviour and nothing else.
 */

import type { AgentAdapter, AgentAdapterOptions, ChannelWriter } from '../../src/core/agent/index.js';
import { MessageStreams } from '../../src/core/agent/message-streams.js';
import { pipe } from '../../src/core/agent/pipe.js';

/** The test events. */
export type TestEvent =
  | { type: 'text-start'; id: string }
  | { type: 'text-delta'; id: string; delta: string }
  | { type: 'text-end'; id: string }
  | { type: 'note'; text: string }
  | { type: 'progress'; done: number }
  | { type: 'ping' };

/** The name of every message the test adapter publishes. */
export const TEST_MESSAGE_NAME = 'test-events';

/** What a test adapter takes beside an adapter's options. */
export interface TestAdapterOptions extends AgentAdapterOptions {
  /** The name of every message it publishes, the test message name by default. */
  name?: string;
}

/**
 * An adapter over the test events, written as each provider writes its own:
 * `text-start` starts its id's stream afresh, `text-delta` streams under the
 * id at `/delta`, `text-end` ends it, `progress` is ephemeral, `ping` stays
 * off the channel.
 * @param channel - The channel to write to.
 * @param options - The adapter's options, and optionally its message name.
 * @returns The adapter.
 */
export const testAdapter = (channel: ChannelWriter, options: TestAdapterOptions = {}): AgentAdapter<TestEvent> => {
  const out = new MessageStreams(channel, options.name ?? TEST_MESSAGE_NAME, 'ai-transport-test', options);
  const write = async (event: TestEvent): Promise<string | undefined> => {
    const type: string = event.type;
    switch (event.type) {
      case 'text-start': {
        return out.publish(event, { starts: event.id });
      }
      case 'text-delta': {
        return out.append(event.id, event, '/delta', event.delta);
      }
      case 'text-end': {
        return out.publish(event, { ends: event.id });
      }
      case 'progress': {
        return out.publish(event, { ephemeral: true });
      }
      case 'ping': {
        return out.skip(type);
      }
      case 'note': {
        return out.publish(event);
      }
      default: {
        event satisfies never;
        throw out.unknownEvent(type);
      }
    }
  };
  return {
    write,
    pipe: async (source, pipeOptions) => pipe(source, write, out, pipeOptions),
    flush: async () => out.flush(),
    close: async () => out.close(),
    abort: () => {
      out.abort();
    },
    [Symbol.asyncDispose]: async () => out[Symbol.asyncDispose](),
  };
};

/**
 * The stream a test delta belongs to, as a client adapter tells an event reader.
 * @param event - The event.
 * @returns The stream and the field of its text, or `undefined`.
 */
export const testStreamOf = (event: TestEvent): { key: string; field: string } | undefined =>
  event.type === 'text-delta' ? { key: event.id, field: 'delta' } : undefined;

/**
 * The stream a test event ends, as a client adapter tells an event reader.
 * @param event - The event.
 * @returns The stream's key, or `undefined`.
 */
export const testEndOf = (event: TestEvent): string | undefined => (event.type === 'text-end' ? event.id : undefined);

/**
 * The events of one streamed text: a start, one delta per fragment, an end.
 * @param id - The stream's id.
 * @param deltas - The fragments.
 * @returns The events in order.
 */
export const textEvents = (id: string, ...deltas: string[]): TestEvent[] => [
  { type: 'text-start', id },
  ...deltas.map((delta): TestEvent => ({ type: 'text-delta', id, delta })),
  { type: 'text-end', id },
];

/**
 * A ReadableStream that emits `events` then closes.
 * @param events - The events to emit.
 * @returns The stream.
 */
export const streamOf = <E>(...events: E[]): ReadableStream<E> =>
  new ReadableStream({
    start: (controller) => {
      for (const event of events) controller.enqueue(event);
      controller.close();
    },
  });

/**
 * An async iterable of `events` that records whether the pipe released it
 * early through `return()`.
 * @param events - The events to yield.
 * @returns The iterable and a flag flipped by `return()`.
 */
export const asyncIterableOf = <E>(...events: E[]): { iterable: AsyncIterable<E>; state: { returned: boolean } } => {
  const state = { returned: false };
  const iterable: AsyncIterable<E> = {
    [Symbol.asyncIterator]: () => {
      const remaining = [...events];
      return {
        // eslint-disable-next-line @typescript-eslint/require-await -- fixture iterator
        next: async () => {
          const value = remaining.shift();
          return value === undefined ? { done: true, value: undefined } : { done: false, value };
        },
        // eslint-disable-next-line @typescript-eslint/require-await -- fixture iterator
        return: async () => {
          state.returned = true;
          return { done: true, value: undefined };
        },
      };
    },
  };
  return { iterable, state };
};

/**
 * A ReadableStream that never delivers, so a pipe over it only ends by signal.
 * @returns The stream.
 */
export const neverEndingStream = <E>(): ReadableStream<E> => new ReadableStream<E>();

/**
 * A promise that never settles.
 * @returns The promise.
 */
export const neverSettles = async <T>(): Promise<T> =>
  // eslint-disable-next-line @typescript-eslint/no-empty-function -- never-settling by design
  new Promise<T>(() => {});

/**
 * An async iterable that yields `events` then throws `error` from the next pull.
 * @param events - The events to yield first.
 * @param error - The error to throw once they are exhausted.
 * @returns The iterable.
 */
export const erroringIterableOf = <E>(events: E[], error: Error): AsyncIterable<E> => ({
  [Symbol.asyncIterator]: () => {
    const remaining = [...events];
    return {
      // eslint-disable-next-line @typescript-eslint/require-await -- fixture iterator
      next: async () => {
        const value = remaining.shift();
        if (value === undefined) throw error;
        return { done: false, value };
      },
    };
  },
});

/**
 * A source that yields `events`, then fires `controller` and never settles, so
 * a pipe reads everything before the cancel reaches it.
 * @param controller - The controller to abort once the events are read.
 * @param events - The events to yield first.
 * @returns The source.
 */
export const abortingAfter = <E>(controller: AbortController, ...events: E[]): AsyncIterable<E> => {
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
