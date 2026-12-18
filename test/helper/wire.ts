/**
 * A simulated Ably wire for adapter tests: write events through an agent
 * adapter over the mock channel, and turn what the channel recorded into the
 * inbound messages a live subscriber would receive and the messages history
 * would hold, as a real channel carries what an adapter writes through Pub/Sub
 * message streams.
 */

import * as Ably from '@ably/pubsub-core';

import type { AgentAdapter, ChannelWriter } from '../../src/core/adapter/index.js';
import { createEventReader, type ReadableFormat } from '../../src/core/client/event-reader.js';
import { createMockChannel, type MockChannel, type MockWrite } from './mock-channel.js';

/** An agent adapter's factory, as the wire helpers call it: the adapter over a channel. */
export type AdapterOn<E> = (channel: ChannelWriter) => AgentAdapter<E>;

/**
 * A fixture serial. Ably's serials sort in publish order, so the number is
 * padded to a fixed width to sort the same way.
 * @param n - The position of the write.
 * @returns The serial.
 */
const serialOf = (n: number): string => `s${String(n).padStart(4, '0')}`;

// eslint-disable-next-line @typescript-eslint/require-await -- an async generator is the shortest async iterable over an array
const sourceOf = async function* <E>(events: E[]): AsyncGenerator<E, void, undefined> {
  yield* events;
};

/**
 * Pipe events through a fresh adapter over a mock channel. The channel's
 * record stops at the last event's writes: the closes the pipe makes as it
 * lets go of its streams are left out, so a test reads what the events wrote.
 * @param adapterOn - The adapter's factory.
 * @param events - The events, in order.
 * @returns The channel, and the serial the pipe handed back for each event.
 */
export const writtenThrough = async <E>(
  adapterOn: AdapterOn<E>,
  events: E[],
): Promise<{ channel: MockChannel; serials: (string | undefined)[] }> => {
  const channel = createMockChannel();
  const serials: (string | undefined)[] = [];
  let written = 0;
  for await (const { serial } of adapterOn(channel).pipeEach(sourceOf(events))) {
    serials.push(serial);
    written = channel.writes.length;
  }
  channel.writes.length = written;
  return { channel, serials };
};

const stateExtras = (streamState: string, headers: unknown): Record<string, unknown> =>
  headers === undefined ? { ai: { streamState } } : { headers, ai: { streamState } };

/**
 * Builders of the writes the mock channel records for an adapter whose
 * messages carry `name`, to compare with `channel.writes`.
 * @param name - The adapter's message name.
 * @returns `publish(serial, data, extras?)` for an event published whole,
 * `open(serial, data, headers?)` for a stream's first delta opening its message,
 * `patch(serial, path, text)` for a later delta appending `text` at `path`,
 * `ended(serial, state?, headers?)` for a stream's message being set to the
 * state it ends in, and `close(serial)` for its stream being closed.
 */
export const writesNamed = (name: string) => ({
  publish: (serial: string, data: unknown, extras?: unknown) => ({
    kind: 'publish',
    serial,
    message: extras === undefined ? { name, data } : { name, data, extras },
  }),
  open: (serial: string, data: unknown, headers?: unknown) => ({
    kind: 'open',
    serial,
    message: { name, data, extras: stateExtras('streaming', headers) },
  }),
  ended: (serial: string, state: 'complete' | 'aborted' = 'complete', headers?: unknown) => ({
    kind: 'update',
    serial,
    message: { extras: stateExtras(state, headers) },
  }),
  patch: (serial: string, path: string, text: string) => ({
    kind: 'patch',
    serial,
    message: { patches: { data: [{ op: 'append', path, data: text }] } },
  }),
  close: (serial: string) => ({ kind: 'close', serial }),
});

/**
 * The events a subscriber reads off deliveries with an event reader.
 * @param deliveries - The deliveries, in order.
 * @param format - The adapter's format.
 * @returns The events, leaving out the deliveries that carry none.
 */
export const eventsRead = <E>(deliveries: Ably.InboundMessage[], format: ReadableFormat<E>): E[] => {
  const reader = createEventReader(format);
  return deliveries.flatMap((delivery) => {
    const read = reader.read(delivery);
    return read === undefined ? [] : [read.event];
  });
};

/**
 * A patch's operations as the channel delivers them: a `set` of a value that
 * is not a string arrives as JSON text with an `encoding` of `json`.
 * @param patches - The patch operations an adapter wrote.
 * @returns The operations as a subscriber receives them.
 */
const asDelivered = (patches: Ably.Message['patches']): Ably.Message['patches'] => {
  if (patches?.data === undefined) return structuredClone(patches);
  return {
    ...structuredClone(patches),
    data: patches.data.map((operation) => {
      // CAST: Ably types an operation's `data` as `any`; the check narrows it.
      const value = operation.data as unknown;
      return operation.op === 'set' && typeof value !== 'string'
        ? { ...operation, data: JSON.stringify(value), encoding: 'json' }
        : structuredClone(operation);
    }),
  };
};

/**
 * The inbound messages a subscriber receives for what the mock channel
 * recorded: a `message.create` for each publish and for the message a
 * stream's first delta opens, then a `message.patch` on that message's
 * serial, with a fresh version, for each later delta, and a `message.update`
 * carrying the whole message for the update that sets the state its stream
 * ends in. Serials are numbered in publish order.
 * @param writes - What the mock channel recorded, in order.
 * @returns The inbound messages, in order.
 */
export const deliveriesOf = (writes: MockWrite[]): Ably.InboundMessage[] => {
  const created = new Map<string, { serial: string; name: string | undefined; data: unknown }>();
  let versions = 0;
  const messages: Ably.InboundMessage[] = [];
  for (const write of writes) {
    if (write.kind === 'publish' || write.kind === 'open') {
      const serial = serialOf(created.size + 1);
      // CAST: `data` is typed `any`; the fixture follows the message's data to deliver it whole.
      created.set(write.serial, { serial, name: write.message.name, data: write.message.data as unknown });
      // CAST: a fixture inbound message with the fields a subscriber reads.
      messages.push({
        ...structuredClone(write.message),
        action: 'message.create',
        serial,
        version: { serial },
      } as Ably.InboundMessage);
      continue;
    }
    const message = created.get(write.serial);
    if ((write.kind !== 'patch' && write.kind !== 'update') || message === undefined) continue;
    versions += 1;
    const version = { serial: `${message.serial}:v${String(versions).padStart(4, '0')}`, sequence: versions };
    if (write.kind === 'update') {
      // CAST: a fixture inbound message with the fields a subscriber reads.
      messages.push({
        name: message.name,
        action: 'message.update',
        serial: message.serial,
        version,
        data: structuredClone(message.data),
        extras: structuredClone(write.message.extras as unknown),
      } as Ably.InboundMessage);
      continue;
    }
    // CAST: as above.
    const delivery = {
      name: message.name,
      action: 'message.patch',
      serial: message.serial,
      version,
      patches: asDelivered(write.message.patches),
    } as Ably.InboundMessage;
    message.data = Ably.applyMessagePatch({ serial: message.serial, data: message.data }, delivery).data;
    messages.push(delivery);
  }
  return messages;
};

/**
 * What a subscriber receives for events written through an adapter.
 * @param adapterOn - The adapter's factory.
 * @param events - The events, in order.
 * @returns The inbound messages, in order.
 */
export const deliveriesThrough = async <E>(adapterOn: AdapterOn<E>, events: E[]): Promise<Ably.InboundMessage[]> => {
  const { live } = await channelWireAcross(adapterOn, [], events);
  return live;
};

/**
 * What history holds after a sequence of deliveries: one stored message per
 * serial, in publish order. A message that was patched or updated is stored
 * whole, every patch applied, as a `message.update` under its last version.
 * @param deliveries - What a live subscriber received, in order.
 * @returns The stored messages, oldest first.
 */
export const historyOf = (deliveries: Ably.InboundMessage[]): Ably.InboundMessage[] => {
  const stored = new Map<string, Ably.InboundMessage>();
  for (const delivery of deliveries) {
    const serial = delivery.serial ?? '';
    const previous = stored.get(serial);
    if (previous === undefined) {
      stored.set(serial, delivery);
      continue;
    }
    stored.set(serial, delivery.action === 'message.update' ? delivery : Ably.applyMessagePatch(previous, delivery));
  }
  return [...stored.values()];
};

/**
 * The same deliveries with every `message.patch` delivered instead as a
 * whole `message.update`: the message with that patch, and every one before
 * it, applied. It is what a subscriber receives when the channel sends each
 * change whole, as it does to repair a stream.
 * @param deliveries - What a live subscriber received, in order.
 * @returns The deliveries, none of them a patch.
 */
export const asWholeUpdates = (deliveries: Ably.InboundMessage[]): Ably.InboundMessage[] => {
  const current = new Map<string, Ably.InboundMessage>();
  return deliveries.map((delivery) => {
    const serial = delivery.serial ?? '';
    const previous = current.get(serial);
    const next =
      previous === undefined || delivery.action !== 'message.patch'
        ? delivery
        : Ably.applyMessagePatch(previous, delivery);
    current.set(serial, next);
    return next;
  });
};

/** Events on a channel: what history stores and what a live subscriber receives. */
export interface ChannelWire {
  /** What history holds for the events, oldest first: one stored message per serial, its patches applied. */
  stored: Ably.InboundMessage[];
  /** What a live subscriber receives for the events, in order: a create per message, then a stream's patches. */
  live: Ably.InboundMessage[];
}

/**
 * The wire for events written through an adapter, with
 * serials that sort in publish order.
 * @param adapterOn - The adapter's factory.
 * @param events - The events, in order.
 * @returns What history stores and what live delivery carries.
 */
export const channelWireOf = async <E>(adapterOn: AdapterOn<E>, events: E[]): Promise<ChannelWire> => {
  const live = await deliveriesThrough(adapterOn, events);
  return { stored: historyOf(live), live };
};

/**
 * The wire for events written before and after a subscriber attached: what
 * history holds for those before, and what live delivery carries for those
 * after, numbered as one run of writes.
 * @param adapterOn - The adapter's factory.
 * @param before - The events already on the channel.
 * @param after - The events written once the subscriber is live.
 * @returns History for `before`, live delivery for `after`.
 */
export const channelWireAcross = async <E>(adapterOn: AdapterOn<E>, before: E[], after: E[]): Promise<ChannelWire> => {
  const channel = createMockChannel();
  const writer = adapterOn(channel).newWriter();
  for (const event of before) writer.write(event);
  await writer.flush();
  const earlier = deliveriesOf(channel.writes);
  for (const event of after) writer.write(event);
  await writer.close();
  return { stored: historyOf(earlier), live: deliveriesOf(channel.writes).slice(earlier.length) };
};
