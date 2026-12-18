import type { EventFormat } from '../core/format.js';
import { writeEvent } from './adapter.js';
import { ANTHROPIC_MESSAGE_NAME, type AnthropicEvent } from './codec/events.js';
import { readEvent } from './read.js';

/**
 * The Anthropic adapter's event format: the name of its messages, the write
 * {@link anthropicAdapter} makes for each event, and the read that turns each
 * delivery of one of its messages back into an event. Pass it to
 * `createEventReader` to read a channel the adapter writes.
 */
export const anthropicFormat: Required<EventFormat<AnthropicEvent>> = {
  name: ANTHROPIC_MESSAGE_NAME,
  write: writeEvent,
  read: readEvent,
};
