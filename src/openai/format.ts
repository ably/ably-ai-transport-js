import type { EventFormat } from '../core/format.js';
import { writeEvent } from './adapter.js';
import { OPENAI_MESSAGE_NAME, type OpenAIEvent } from './codec/events.js';
import { readEvent } from './read.js';

/**
 * The OpenAI adapter's event format: the name of its messages, the write
 * {@link openaiAdapter} makes for each event, and the read that turns each
 * delivery of one of its messages back into an event. Pass it to
 * `createEventReader` to read a channel the adapter writes.
 */
export const openaiFormat: Required<EventFormat<OpenAIEvent>> = {
  name: OPENAI_MESSAGE_NAME,
  write: writeEvent,
  read: readEvent,
};
