import type * as Anthropic from '@anthropic-ai/sdk/resources/messages';

import type { MessageDelivery } from '../core/format.js';
import { eventOf, readDelta } from '../core/format-read.js';
import type { AnthropicEvent } from './codec/events.js';

const blockDelta = (
  delivery: MessageDelivery,
  e: Anthropic.RawContentBlockDeltaEvent,
): Anthropic.RawContentBlockDeltaEvent | undefined => {
  const { delta } = e;
  switch (delta.type) {
    case 'text_delta': {
      return readDelta(delivery, '/delta/text', e, (text) => ({ ...e, delta: { ...delta, text } }));
    }
    case 'thinking_delta': {
      return readDelta(delivery, '/delta/thinking', e, (thinking) => ({ ...e, delta: { ...delta, thinking } }));
    }
    case 'input_json_delta': {
      return readDelta(delivery, '/delta/partial_json', e, (partial_json) => ({
        ...e,
        delta: { ...delta, partial_json },
      }));
    }
    default: {
      return e;
    }
  }
};

/**
 * Read one delivery of an Anthropic adapter's message as the event it
 * carries: the inverse of the adapter's write. A `content_block_delta` of
 * text, thinking or tool input carries the text the delivery appended to its
 * message's `delta.text`, `delta.thinking` or `delta.partial_json`. Every
 * other event is the message's `data` as it is.
 * @param delivery - The message as it now stands and the operations that brought it there.
 * @returns The event, or `undefined` for a delivery that appended no text to a delta's message.
 * @throws {Ably.ErrorInfo} `MessageDecodeFailed` when the message's `data` is not an object with a `type`.
 */
export const readEvent = (delivery: MessageDelivery): AnthropicEvent | undefined => {
  const e = eventOf<AnthropicEvent>(delivery.message);
  return e.type === 'content_block_delta' ? blockDelta(delivery, e) : e;
};
