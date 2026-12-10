import * as Ably from '@ably/pubsub-core';

import { ErrorCode } from '../../errors.js';
import type { AgentAdapterOptions } from './agent-adapter.js';
import type { ChannelWriter } from './channel-writer.js';

const RELAY_UNSUPPORTED_EVENT_TYPE = 'AblyRelayUnsupportedEvent';

/** A JSON value, as the relay requires of a handoff, since it stores one in Temporal workflow history. */
export type RelayJsonValue = string | number | boolean | null | RelayJsonValue[] | { [key: string]: RelayJsonValue };

/**
 * An event the Temporal Workflow Streams relay in
 * `@ably/pubsub-server/temporal` read from a Workflow Stream. A relay adapter
 * writes its `data` and reads the rest for its logs only.
 * @template D - What the route's topics carry as `data`.
 */
export interface RelayEvent<D> {
  /** The Workflow Stream topic the event was published to. */
  topic: string;
  /** The event's offset in the Workflow Stream. */
  offset: number;
  /**
   * The event, as the source workflow published it, decoded by the worker's
   * payload converter. The relay does not check it against `D`, so it can be
   * anything the workflow published.
   */
  data: D;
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
 * @template D - What the route's topics carry as `data`.
 */
export interface RelayAdapter<D> {
  /**
   * Write the event in its turn, after the events written before it. Returns
   * without waiting for the channel.
   * @param event - The event the relay read.
   * @throws {Ably.ErrorInfo} `InvalidArgument` that carries `type: 'AblyRelayUnsupportedEvent'` for an event the adapter can never write, such as one of a type it does not know. It asks the relay to skip that one event, log it and count it, and carry on.
   * @throws {Ably.ErrorInfo} `InvalidArgument` without that `type` for an event that is malformed, which the relay treats as a failure it does not retry.
   * @throws {Ably.ErrorInfo} The error that stopped the adapter, once the channel has refused an earlier event's write.
   */
  write(event: RelayEvent<D>): void;
  /**
   * Wait until every event written so far is on the channel, keeping open
   * streams open, as an agent adapter's `flush` does.
   * @returns The handoff for this point.
   * @throws {Ably.ErrorInfo} As an agent adapter's `flush`, which includes the error that stopped the adapter.
   */
  flush(): Promise<RelayAdapterResult>;
  /**
   * Wait until every event written is on the channel and stop the adapter, as
   * an agent adapter's `close` does. It ends no stream: the handoff names a
   * stream the route's events never ended, and an adapter the factory creates
   * from that handoff carries it on in the same message.
   * @returns The handoff for this point.
   * @throws {Ably.ErrorInfo} As an agent adapter's `close`, which includes the error that stopped the adapter.
   */
  close(): Promise<RelayAdapterResult>;
  /**
   * Stop the adapter at once, as an agent adapter's `abort` does: drop the
   * events not yet written, wait for no ack, repair nothing and end no
   * stream, so the retry that adopts the last checkpoint's handoff is the only
   * writer on those messages. Never throws, and a second call does nothing.
   */
  abort(): void;
}

/**
 * Creates the {@link RelayAdapter} for one activity attempt of a route.
 * Register it in the `adapters` option of the relay's worker plugin.
 * @template D - What the route's topics carry as `data`.
 * @param channel - The route's channel, which the relay gives out from its channel pool. It must have `getMessage` for the attempt to carry on a stream left open.
 * @param handoff - The handoff of the route's last checkpoint, or `null` when the route starts.
 * @returns The adapter.
 * @throws {Ably.ErrorInfo} `InvalidArgument` when the handoff is not one a relay adapter returned, or names a stream and the channel has no `getMessage`.
 */
export type RelayAdapterFactory<D> = (channel: ChannelWriter, handoff: RelayJsonValue | null) => RelayAdapter<D>;

/**
 * Options for a relay adapter factory: an agent adapter's, less the handoff,
 * which the relay passes to the factory for each activity attempt.
 */
export type RelayAdapterOptions = Omit<AgentAdapterOptions, 'handoff'>;

/**
 * The error a relay adapter's `write` throws for one event it can never
 * write. The relay reads the `type` off it, where its own
 * `unsupportedRelayEvent()` would need a Temporal dependency.
 * @param reason - Why the event cannot be written, which completes the message "unable to write event; …".
 * @returns The error, an `InvalidArgument` that carries the relay's `type`.
 */
export const unsupportedRelayEvent = (reason: string): Ably.ErrorInfo & { type: string } =>
  Object.assign(new Ably.ErrorInfo(`unable to write event; ${reason}`, ErrorCode.InvalidArgument, 400), {
    type: RELAY_UNSUPPORTED_EVENT_TYPE,
  });
