/**
 * What every provider format's `read` shares: taking a message's `data` as
 * the provider's event, and making a delta event from the text a delivery
 * appended. A provider's `read` is then a `switch` that names each delta
 * type's path, the same paths its `write` appends at.
 */

import * as Ably from '@ably/pubsub-core';

import { ErrorCode } from '../errors.js';
import { isRecord } from '../utils.js';
import type { MessageDelivery } from './format.js';

/**
 * A message's `data` as the format's event.
 * @template E - The format's event union.
 * @param message - A message under the format's name.
 * @returns The event.
 * @throws {Ably.ErrorInfo} `MessageDecodeFailed` when the `data` is not an object with a `type`.
 */
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- the caller names the event union its format's messages carry, which the wire cannot prove
export const eventOf = <E extends { type: string }>(message: Ably.InboundMessage): E => {
  const data: unknown = message.data;
  if (!isRecord(data) || typeof data.type !== 'string') {
    throw new Ably.ErrorInfo(
      'unable to read message; its data is not an event with a type',
      ErrorCode.MessageDecodeFailed,
      500,
    );
  }
  // CAST: wire trust boundary. The adapter publishes its events under the
  // format's name, and only the `type` is checked: whoever reads the event
  // decides what to make of its other fields.
  return data as unknown as E;
};

/**
 * The delta event for one delivery of a stream's message.
 * @template E - The delta event's type.
 * @param delivery - The delivery.
 * @param path - The JSON Pointer path the format's `write` appends the delta's text at.
 * @param event - The message's `data`, which carries all the stream's text so far at `path`.
 * @param withText - Returns `event` with the given text in place of the text at `path`.
 * @returns `event` as it is for a delivery of the whole message, which no delta of the stream has been read from. Otherwise `event` with the text the delivery appended at `path`, or `undefined` when it appended none there.
 */
export const readDelta = <E>(
  delivery: MessageDelivery,
  path: string,
  event: E,
  withText: (text: string) => E,
): E | undefined => {
  let text = '';
  for (const operation of delivery.operations) {
    if (operation.path === undefined || operation.path === '') return event;
    // CAST: Ably types an operation's `data` as `any`; the check narrows it.
    const appended = operation.data as unknown;
    if (operation.op === 'append' && operation.path === path && typeof appended === 'string') text += appended;
  }
  return text === '' ? undefined : withText(text);
};
