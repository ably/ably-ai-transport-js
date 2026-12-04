/**
 * A simulated Ably wire for codec round-trip tests: turn what a codec encodes
 * into the inbound messages a live subscriber would receive, with the serial
 * bookkeeping the pipe writer does on a real channel, and decode them back
 * through a decoder.
 */

import type * as Ably from '@ably/pubsub-core';

import type { Codec, EncodedMessage } from '../../src/core/codec/index.js';
import { createDecoder } from '../../src/core/decoder/index.js';
import { ENDS_FIELD, readOwnExtras, STREAM_FIELD, withOwnField } from '../../src/core/wire.js';

/**
 * Encode every event to the messages it produces.
 * @param codec - The codec.
 * @param events - The events, in order.
 * @returns The encoded messages, in order.
 */
export const encodeAll = <E>(codec: Codec<E>, events: E[]): EncodedMessage[] => events.flatMap((e) => codec.encode(e));

/**
 * The inbound messages a subscriber receives for a sequence of encoded
 * messages: a publish, or an append to a key that is not live, becomes a
 * `message.create` with a fresh serial that is remembered under its key; an
 * append to a live key or an update becomes the matching action on the key's
 * serial with a fresh version; `starts` forgets its key before the message and
 * `ends` after it. Every write under a
 * live key carries the adapter's `stream` marker and a closer carries `ends`
 * with the serial it ends, as the pipe writer stamps them. This mirrors the
 * pipe writer's key table.
 * @param encoded - The encoded messages, in order.
 * @returns The inbound messages, in order.
 */
export const deliveriesOf = (encoded: EncodedMessage[]): Ably.InboundMessage[] => {
  const keys = new Map<string, string>();
  let serials = 0;
  let versions = 0;
  const messages: Ably.InboundMessage[] = [];

  for (const { message, publish, append, update, ends, starts } of encoded) {
    if (starts !== undefined) keys.delete(starts);
    const key = append ?? update;
    const live = key === undefined ? undefined : keys.get(key);
    const ended = ends === undefined ? undefined : keys.get(ends);
    let stamped = ended === undefined ? message : withOwnField(message, ENDS_FIELD, ended);
    if (live === undefined) {
      if (update !== undefined) throw new Error(`no live key '${update}'`);
      serials += 1;
      const serial = `s${String(serials)}`;
      const opens = publish ?? append;
      if (opens !== undefined) {
        keys.set(opens, serial);
        stamped = withOwnField(stamped, STREAM_FIELD, true);
      }
      // CAST: a fixture inbound message with the fields a codec decodes.
      messages.push({ ...stamped, action: 'message.create', serial, version: { serial } } as Ably.InboundMessage);
    } else {
      const serial = live;
      versions += 1;
      const version = `${serial}:v${String(versions)}`;
      const action = append === undefined ? 'message.update' : 'message.append';
      stamped = withOwnField(stamped, STREAM_FIELD, true);
      // CAST: as above.
      messages.push({ ...stamped, action, serial, version: { serial: version } } as Ably.InboundMessage);
    }
    if (ends !== undefined) keys.delete(ends);
  }
  return messages;
};

const stringOf = (data: unknown): string => (typeof data === 'string' ? data : '');

/**
 * What history holds after a sequence of encoded messages: one stored message
 * per serial, in publish order, with the appends' `data` joined onto it and the
 * `name` and `extras` of the last write, as Ably's append and update replace
 * them.
 * @param encoded - The encoded messages, in order.
 * @returns The stored messages, oldest first.
 */
export const historyOf = (encoded: EncodedMessage[]): Ably.InboundMessage[] => {
  const stored = new Map<string, Ably.InboundMessage>();
  for (const delivery of deliveriesOf(encoded)) {
    const previous = stored.get(delivery.serial ?? '');
    if (previous === undefined || delivery.action === 'message.update') {
      stored.set(delivery.serial ?? '', { ...delivery, action: 'message.create' });
    } else {
      // CAST: `data` is typed `any`; the fixture joins the strings the codecs stream.
      const data: unknown = stringOf(previous.data) + stringOf(delivery.data);
      stored.set(delivery.serial ?? '', { ...delivery, action: 'message.create', data });
    }
  }
  return [...stored.values()];
};

/**
 * Decode inbound messages in order through one fresh decoder over the codec.
 * @param codec - The codec.
 * @param messages - The inbound messages, in order.
 * @returns The decoded events, in order.
 */
export const decodeAll = <E>(codec: Codec<E>, messages: Ably.InboundMessage[]): E[] => {
  const decoder = createDecoder(codec);
  return messages.flatMap((m) => decoder.decode(m).flatMap(({ event }) => (event === undefined ? [] : [event])));
};

/**
 * Encode `events` and decode the resulting wire with the same codec.
 * @param codec - The codec.
 * @param events - The events, in order.
 * @returns The decoded events, in order.
 */
export const roundTrip = <E>(codec: Codec<E>, events: E[]): E[] =>
  decodeAll(codec, deliveriesOf(encodeAll(codec, events)));

/**
 * The fixture wire names serials `s1`, `s2`… and version serials `s1:v1`,
 * `s1:v2`…; Ably's serials sort in publish order, so pad each number to a
 * fixed width to sort these the same way.
 * @param serial - A fixture serial or version serial.
 * @returns The same serial, padded.
 */
const sortable = (serial: string): string => serial.replaceAll(/\d+/g, (n) => n.padStart(4, '0'));

/**
 * A fixture message with every serial it carries made sortable: its own, its
 * version's, and the one a closer names under `extras.ai.ends`.
 * @param message - The fixture message.
 * @returns The message with sortable serials.
 */
const withSortableSerials = (message: Ably.InboundMessage): Ably.InboundMessage => {
  const ends = readOwnExtras(message.extras)?.[ENDS_FIELD];
  const stamped: Ably.Message = typeof ends === 'string' ? withOwnField(message, ENDS_FIELD, sortable(ends)) : message;
  // CAST: the stamped copy keeps every field of the inbound message it was made from.
  return {
    ...stamped,
    serial: sortable(message.serial ?? ''),
    version: { ...message.version, serial: sortable(message.version.serial ?? '') },
  } as Ably.InboundMessage;
};

/** Events on a channel: what history stores and what a live subscriber receives. */
export interface ChannelWire {
  /** What history holds for the events, oldest first: one stored message per serial, appends joined. */
  stored: Ably.InboundMessage[];
  /** What a live subscriber receives for the events, in order: a create per message, then its appends. */
  live: Ably.InboundMessage[];
}

/**
 * The wire for events written with `pipe` or `send` through a codec, with
 * serials that sort in publish order.
 * @param codec - The codec.
 * @param events - The events, in order.
 * @returns What history stores and what live delivery carries.
 */
export const channelWireOf = <E>(codec: Codec<E>, events: E[]): ChannelWire => {
  const encoded = encodeAll(codec, events);
  return {
    stored: historyOf(encoded).map((message) => withSortableSerials(message)),
    live: deliveriesOf(encoded).map((message) => withSortableSerials(message)),
  };
};

/**
 * The wire for events written before and after a subscriber attached: what
 * history holds for those before, and what live delivery carries for those
 * after, numbered as one run of writes.
 * @param codec - The codec.
 * @param before - The events already on the channel.
 * @param after - The events written once the subscriber is live.
 * @returns History for `before`, live delivery for `after`.
 */
export const channelWireAcross = <E>(codec: Codec<E>, before: E[], after: E[]): ChannelWire => {
  const earlier = channelWireOf(codec, before);
  return { stored: earlier.stored, live: channelWireOf(codec, [...before, ...after]).live.slice(earlier.live.length) };
};
