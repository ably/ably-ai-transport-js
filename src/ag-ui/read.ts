import type * as AGUI from '@ag-ui/core';

import type { MessageDelivery } from '../core/format.js';
import { eventOf, readDelta } from '../core/format-read.js';
import type { PlainTyped } from './events.js';

/**
 * Read one delivery of an AG-UI adapter's message as the event it carries:
 * the inverse of the adapter's write. A `TEXT_MESSAGE_CONTENT`,
 * `TOOL_CALL_ARGS` or `REASONING_MESSAGE_CONTENT` carries the text the
 * delivery appended to its message's `delta`. Every other event is the
 * message's `data` as it is.
 * @param delivery - The message as it now stands and the operations that brought it there.
 * @returns The event, or `undefined` for a delivery that appended no text to a content event's message.
 * @throws {Ably.ErrorInfo} `MessageDecodeFailed` when the message's `data` is not an object with a `type`.
 */
export const readEvent = (delivery: MessageDelivery): AGUI.Event | undefined => {
  const event = eventOf<AGUI.Event>(delivery.message);
  // CAST: the same event, its enum-typed `type` read as the string it holds
  // so the switch below narrows on it. See `PlainTyped`.
  const e = event as PlainTyped<AGUI.Event>;
  switch (e.type) {
    case 'TEXT_MESSAGE_CONTENT':
    case 'TOOL_CALL_ARGS':
    case 'REASONING_MESSAGE_CONTENT': {
      // CAST: the narrowed event is the AG-UI event it was read from, with its text replaced.
      return readDelta(delivery, '/delta', e, (delta) => ({ ...e, delta })) as AGUI.Event | undefined;
    }
    default: {
      return event;
    }
  }
};
