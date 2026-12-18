/**
 * Waiting primitives and a history drain for the integration tier.
 *
 * The recorder is what keeps these suites off the clock: it buffers every
 * delivery as it arrives and re-checks pending predicates on each one, so a
 * test awaits the delivery it needs rather than sleeping and re-reading a
 * growing array. The only deadline is vitest's own test timeout.
 */

import type * as Ably from '@ably/pubsub-core';

/** A buffered, predicate-awaitable view of the messages a subscriber receives. */
export interface MessageRecorder {
  /** Every message recorded so far, in delivery order. */
  readonly messages: Ably.InboundMessage[];
  /** Record one message, settling any predicate it satisfies. Pass to `channel.subscribe`. */
  record: (message: Ably.InboundMessage) => void;
  /**
   * Resolve once `predicate` holds over the recorded messages. Checked
   * immediately, then again on each delivery, so one that already arrived
   * resolves without waiting.
   * @param predicate - The condition to wait for.
   * @returns Resolves when the predicate holds.
   */
  waitFor: (predicate: (messages: Ably.InboundMessage[]) => boolean) => Promise<void>;
}

/**
 * Create a {@link MessageRecorder}.
 * @returns A recorder whose `record` is a subscribe listener.
 */
export const createMessageRecorder = (): MessageRecorder => {
  const messages: Ably.InboundMessage[] = [];
  const waiters: { predicate: (messages: Ably.InboundMessage[]) => boolean; resolve: () => void }[] = [];

  return {
    messages,
    record: (message) => {
      messages.push(message);
      // Settle back-to-front so removing a satisfied waiter cannot skip one.
      for (let i = waiters.length - 1; i >= 0; i--) {
        const waiter = waiters[i];
        if (waiter?.predicate(messages)) {
          waiters.splice(i, 1);
          waiter.resolve();
        }
      }
    },
    waitFor: async (predicate) => {
      if (predicate(messages)) return;
      await new Promise<void>((resolve) => {
        waiters.push({ predicate, resolve });
      });
    },
  };
};

/**
 * A stream fed by the test one event at a time, so a scenario can wait for
 * one event to reach a subscriber before it sends the next.
 * @returns The stream to pipe, `push` to enqueue an event, and `finish` to close it.
 */
export const controlledStream = <E>(): { source: ReadableStream<E>; push: (event: E) => void; finish: () => void } => {
  let controller: ReadableStreamDefaultController<E> | undefined;
  const source = new ReadableStream<E>({
    start: (c) => {
      controller = c;
    },
  });
  return {
    source,
    push: (event) => controller?.enqueue(event),
    finish: () => controller?.close(),
  };
};

/**
 * Every message on the channel up to its attach point, oldest first. History
 * pages arrive newest first and are reversed into channel order. Attaches the
 * channel.
 * @param channel - The channel to read.
 * @param limit - Messages per page.
 * @returns The messages, oldest first.
 */
export const drainHistory = async (channel: Ably.RealtimeChannel, limit = 50): Promise<Ably.InboundMessage[]> => {
  await channel.attach();
  const newestFirst: Ably.InboundMessage[] = [];
  let page = await channel.history({ untilAttach: true, limit });
  newestFirst.push(...page.items);
  while (page.hasNext()) {
    const next = await page.next();
    if (!next) break;
    page = next;
    newestFirst.push(...page.items);
  }
  return newestFirst.toReversed();
};

/** The channel method every Pub/Sub message stream sends its writes through, an ably-js internal. */
interface StreamWrites {
  sendUpdate: (message: Ably.Message, action: string, ...rest: unknown[]) => Promise<unknown>;
}

/**
 * Make the first patch a message stream on `channel` sends fail, so the
 * stream repairs its message with one update. A message stream writes through
 * the channel's internal `sendUpdate`, which is the narrowest point that fails
 * one patch while leaving the stream's own handling of the failure real.
 * Every other write goes to the real channel.
 * @param channel - The real channel, which the adapter then writes to.
 * @param error - The rejection to inject.
 */
export const failFirstPatch = (channel: Ably.RealtimeChannel, error: Error): void => {
  // CAST: `sendUpdate` is an ably-js internal that the public channel type does not name.
  const internal = channel as unknown as StreamWrites;
  const real = internal.sendUpdate.bind(channel);
  let injected = false;
  internal.sendUpdate = async (message, action, ...rest) => {
    if (action === 'message.patch' && !injected) {
      injected = true;
      throw error;
    }
    return real(message, action, ...rest);
  };
};

/**
 * The deliveries that carry an event, for a subscriber that reads each whole
 * message as one. The update that sets the state a stream ends in repeats
 * the content of a message the subscriber has already read, so it is left
 * out. An update to a message not yet read, as a late joiner or history
 * gives, stays.
 * @param messages - The deliveries, in channel order.
 * @returns The deliveries, less each update to a message already read.
 */
export const withoutStateUpdates = (messages: Ably.InboundMessage[]): Ably.InboundMessage[] =>
  messages.filter(
    (message, index) =>
      message.action !== 'message.update' || !messages.slice(0, index).some((m) => m.serial === message.serial),
  );
