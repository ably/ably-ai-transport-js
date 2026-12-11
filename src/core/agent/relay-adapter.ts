/**
 * The relay adapter: the shape of the adapter that the
 * Pub/Sub SDK's Temporal Workflow Streams relay (`AblyRelayPlugin` in
 * `@ably/pubsub-server/temporal`) writes a route's events to, and the
 * factory that builds one over a format's code, as an agent adapter is
 * built.
 *
 * The relay creates one adapter per activity attempt, from the handoff of the
 * route's last checkpoint, and stores the handoff each `flush` and `close`
 * resolves with in its next checkpoint. That handoff is an agent adapter's, so
 * an attempt adopts the streams the last checkpoint left open and carries each
 * on in the same message: a response that a checkpoint or a retry cuts stays
 * on one serial.
 *
 * The relay's types are declared here structurally rather than imported, so
 * this package takes no dependency on Temporal or on the relay's entry point.
 * A factory of the type this module declares is assignable to the relay's
 * `RelayAdapterFactory`.
 */

import * as Ably from '@ably/pubsub-core';

import { ErrorCode } from '../../errors.js';
import { LogLevel, makeLogger } from '../../logger.js';
import { errorMessage, settled } from '../../utils.js';
import type { EventFormat } from '../format.js';
import { type AgentAdapterOptions, checkFormat, type EventWriterResult, type WriterHandoff } from './agent-adapter.js';
import type { ChannelWriter } from './channel-writer.js';
import { prepareHeaders } from './headers.js';
import { MessageStreams, type MessageStreamsOptions, typeOf, type WriteEvent } from './message-streams.js';

/**
 * The `type` the relay reads off an error that `write` throws to have it skip
 * that one event, log it and count it, rather than fail the route. The relay's
 * `unsupportedRelayEvent()` makes such an error; this package carries the type
 * on an `Ably.ErrorInfo` instead, since it has no Temporal dependency.
 */
const RELAY_UNSUPPORTED_EVENT_TYPE = 'AblyRelayUnsupportedEvent';

/**
 * The error a relay adapter's `write` throws for an event it can never write,
 * which the relay skips.
 * @param reason - Why the event cannot be written, which completes the message "unable to write event; …".
 * @returns The error, an `InvalidArgument` that carries the relay's `type`.
 */
export const unsupportedRelayEvent = (reason: string): Ably.ErrorInfo & { type: string } =>
  Object.assign(new Ably.ErrorInfo(`unable to write event; ${reason}`, ErrorCode.InvalidArgument, 400), {
    type: RELAY_UNSUPPORTED_EVENT_TYPE,
  });

/** A JSON value, as the relay requires of a handoff, since it stores one in Temporal workflow history. */
export type RelayJsonValue = string | number | boolean | null | RelayJsonValue[] | { [key: string]: RelayJsonValue };

/**
 * An event the relay read from a Workflow Stream. The adapter writes its
 * `data` and reads the rest for its logs only.
 * @template E - What the route's topics carry as `data`.
 */
export interface RelayEvent<E> {
  /** The Workflow Stream topic the event was published to. */
  topic: string;
  /** The event's offset in the Workflow Stream. */
  offset: number;
  /**
   * The event, as the source workflow published it, decoded by the worker's
   * payload converter. The relay does not check it against `E`, so it can be
   * anything the workflow published.
   */
  data: E;
}

/** What a {@link RelayAdapter}'s `flush` and `close` resolve with. */
export interface RelayAdapterResult {
  /**
   * The streams left open, for the relay to store with its checkpoint and pass
   * to the factory of the next attempt, or `null` when none is open. It names
   * each stream's key and message serial, and holds no event content.
   */
  handoff: RelayJsonValue | null;
}

/**
 * Writes one relay route's events on one channel, for one activity attempt,
 * as an agent adapter writes them. Its shape is the relay's `RelayAdapter`,
 * declared here so this package needs no Temporal dependency.
 * @template E - What the route's topics carry as `data`.
 */
export interface RelayAdapter<E> {
  /**
   * Write the event in its turn, after the events written before it. Returns
   * without waiting for the channel.
   * @param event - The event the relay read.
   * @throws {Ably.ErrorInfo} `InvalidArgument` that carries `type: 'AblyRelayUnsupportedEvent'` for an event the adapter can never write, such as one of a type it does not know. It asks the relay to skip that one event, log it and count it, and carry on.
   * @throws {Ably.ErrorInfo} `InvalidArgument` without that `type` for an event that is malformed, which the relay treats as a failure it does not retry.
   * @throws {Ably.ErrorInfo} The error that stopped the adapter, once the channel has refused an earlier event's write.
   */
  write(event: RelayEvent<E>): void;
  /**
   * Wait until every event written so far is on the channel, keeping open
   * streams open, as an agent adapter's `flush` does.
   * @returns The handoff for this point.
   * @throws {Ably.ErrorInfo} As an agent adapter's `flush`, which includes the error that stopped the adapter.
   */
  flush(): Promise<RelayAdapterResult>;
  /**
   * Wait until every event written is on the channel and stop the adapter, as
   * an agent adapter's `close` does. It ends no stream: the handoff names a stream
   * the route's events never ended, and an adapter the factory creates from
   * that handoff carries it on in the same message.
   * @returns The handoff for this point.
   * @throws {Ably.ErrorInfo} As an agent adapter's `close`, which includes the error that stopped the adapter.
   */
  close(): Promise<RelayAdapterResult>;
  /**
   * Stop the adapter at once, as an agent adapter's `abort` does: drop the events not
   * yet written, wait for no ack, repair nothing and end no stream, so the
   * retry that adopts the last checkpoint's handoff is the only writer on
   * those messages. Never throws, and a second call does nothing.
   */
  abort(): void;
}

/**
 * Creates the {@link RelayAdapter} for one activity attempt of a route.
 * Register it in the `adapters` option of the relay's worker plugin.
 * @template E - What the route's topics carry as `data`.
 * @param channel - The route's channel, which the relay gives out from its channel pool. It must have `getMessage` for the attempt to adopt a stream left open.
 * @param handoff - The handoff of the route's last checkpoint, or `null` when the route starts.
 * @returns The adapter.
 * @throws {Ably.ErrorInfo} `InvalidArgument` when the handoff is not one a relay adapter returned, or names a stream and the channel has no `getMessage`.
 */
export type RelayAdapterFactory<E> = (channel: ChannelWriter, handoff: RelayJsonValue | null) => RelayAdapter<E>;

/**
 * Options for a relay adapter factory: an agent adapter's, less the handoff,
 * which the relay passes to the factory for each activity attempt.
 */
export type RelayAdapterOptions = Omit<AgentAdapterOptions, 'handoff'>;

/** The Ably-Agent entry a relay adapter over an application's own format reports. */
const CUSTOM_RELAY_AGENT = 'ai-transport-custom';

/**
 * The relay's form of an adapter's result: the handoff as plain JSON, or
 * `null` when no stream is open, which keeps the checkpoint small.
 * @param result - What the adapter's flush or close resolved with.
 * @returns The relay's result.
 */
const toRelayResult = (result: EventWriterResult): RelayAdapterResult => {
  const { streams } = result.handoff;
  return streams.length === 0
    ? // eslint-disable-next-line unicorn/no-null -- the relay's contract names null as the handoff that carries nothing
      { handoff: null }
    : { handoff: { streams: streams.map(({ key, serial }) => ({ key, serial })) } };
};

const handoffOption = (handoff: RelayJsonValue | null): Pick<MessageStreamsOptions, 'handoff'> =>
  // CAST: the handoff is JSON read back from workflow history, which no type
  // narrows to a WriterHandoff; the message streams check its shape when they are created.
  handoff === null ? {} : { handoff: handoff as unknown as WriterHandoff };

/**
 * Create a relay adapter factory that turns each event's `data` into the
 * event a format's code writes, for a route whose topics carry something
 * other than those events.
 * @template D - What the route's topics carry as `data`.
 * @template E - The events the format's code writes.
 * @param name - The name of every message the adapter publishes.
 * @param agent - The adapter's Ably-Agent entry, for the usage report.
 * @param write - The format's code for one event.
 * @param options - See {@link RelayAdapterOptions}.
 * @param toEvent - Turns an event's `data` into the event to write, or into `undefined` for one with nothing to write, which the adapter skips. Whatever it throws, `write` throws.
 * @returns The factory.
 * @throws {Ably.ErrorInfo} `InvalidArgument` when a header value is not a string, number, boolean or null.
 */
export const createMappedRelayAdapter = <D, E>(
  name: string,
  agent: string,
  write: WriteEvent<E>,
  options: RelayAdapterOptions,
  toEvent: (data: D) => E | undefined,
): RelayAdapterFactory<D> => {
  // Checked here, so a bad header fails when the worker registers the factory
  // rather than on the route's first attempt.
  const headers = prepareHeaders(options.headers, 'create relay adapter');
  const logger = (options.logger ?? makeLogger({ logLevel: LogLevel.Silent })).withContext({
    component: 'RelayAdapter',
  });

  return (channel, handoff) => {
    logger.trace('RelayAdapter();', { adopting: handoff !== null });
    const out = new MessageStreams(channel, name, agent, {
      logger,
      ...(headers !== undefined && { headers }),
      ...handoffOption(handoff),
    });
    let closed = false;

    return {
      write: ({ topic, offset, data }) => {
        logger.trace('RelayAdapter.write();', { topic, offset });
        if (out.stopped !== undefined) throw out.stopped;
        // The message streams refuse a write after close only when the write
        // runs, after `write` has returned, so the relay adapter refuses it here.
        if (closed) {
          logger.error('RelayAdapter.write(); the adapter is closed', { topic, offset });
          throw new Ably.ErrorInfo('unable to write; the relay adapter is closed', ErrorCode.StreamClosed, 400);
        }
        try {
          const event = toEvent(data);
          if (event === undefined) {
            logger.debug('RelayAdapter.write(); nothing to write for the event', { topic, offset });
            return;
          }
          const written = write(out, event);
          if (written === undefined) throw unsupportedRelayEvent(`unknown type '${typeOf(event)}'`);
          // Not awaited: the relay's `write` returns nothing. A failed write
          // stops the adapter, which the next `write` throws and `flush` and
          // `close` reject with.
          void settled(written);
        } catch (error) {
          logger.error('RelayAdapter.write(); the event cannot be written', {
            topic,
            offset,
            error: errorMessage(error),
          });
          throw error;
        }
      },
      flush: async () => {
        logger.trace('RelayAdapter.flush();');
        return toRelayResult(await out.flush());
      },
      close: async () => {
        logger.trace('RelayAdapter.close();');
        closed = true;
        return toRelayResult(await out.close());
      },
      abort: () => {
        logger.trace('RelayAdapter.abort();');
        out.abort();
      },
    };
  };
};

/**
 * Create the relay adapter factory for a route whose Workflow Stream topics
 * carry an application's own events, as a workflow or its activities publish
 * them, for the Pub/Sub SDK's relay (`AblyRelayPlugin` in
 * `@ably/pubsub-server/temporal`). It writes them as an agent adapter
 * {@link createAgentAdapter} creates over the same format does. Register it
 * under a name in the plugin's `adapters`, and name that adapter in the route:
 *
 * ```ts
 * new AblyRelayPlugin({ pool, adapters: { agent: createRelayAdapter(format) } });
 * ```
 *
 * An event the format's code has no case for, such as one from a producer
 * newer than the format, throws an `InvalidArgument` that carries
 * `type: 'AblyRelayUnsupportedEvent'`, which asks the relay to skip that one
 * event, log it and count it, and carry on with the next. Whatever else the
 * code throws, `write` throws as it is, which the relay treats as a failure it
 * does not retry.
 *
 * `write` hands the event's write over without waiting for the channel, which
 * keeps the order of the calls. Once the channel has refused a write, the
 * adapter has stopped: each `write` called after that throws the channel's
 * error, and `flush` and `close` reject with it.
 * A `write` called after `close` throws `StreamClosed`.
 *
 * Each activity attempt writes through an adapter of its own, and the relay's
 * checkpoints carry that adapter's handoff, so a stream a checkpoint or a
 * retry cuts carries on in the same message. A retried relay activity writes
 * the events since the last checkpoint again, so a subscriber can read some
 * events twice.
 * @template E - The event union, which the route's topics carry as `data`.
 * @param format - The name of the adapter's messages and its code for one event, as for {@link createAgentAdapter}.
 * @param options - See {@link RelayAdapterOptions}.
 * @returns The factory.
 * @throws {Ably.ErrorInfo} `InvalidArgument` when the format has no name or no `write` function, or a header value is not a string, number, boolean or null.
 */
export const createRelayAdapter = <E>(
  format: EventFormat<E>,
  options: RelayAdapterOptions = {},
): RelayAdapterFactory<E> => {
  checkFormat(format, 'create relay adapter');
  return createMappedRelayAdapter(format.name, CUSTOM_RELAY_AGENT, format.write, options, (data: E) => data);
};
