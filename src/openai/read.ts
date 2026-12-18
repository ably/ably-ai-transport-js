import type { MessageDelivery } from '../core/format.js';
import { eventOf, readDelta } from '../core/format-read.js';
import type { OpenAIEvent } from './codec/events.js';

/**
 * Read one delivery of an OpenAI adapter's message as the event it carries:
 * the inverse of the adapter's write. A delta event of a type the adapter
 * streams carries the text the delivery appended to its message's `delta`.
 * Every other event is the message's `data` as it is.
 * @param delivery - The message as it now stands and the operations that brought it there.
 * @returns The event, or `undefined` for a delivery that appended no text to a delta's message.
 * @throws {Ably.ErrorInfo} `MessageDecodeFailed` when the message's `data` is not an object with a `type`.
 */
export const readEvent = (delivery: MessageDelivery): OpenAIEvent | undefined => {
  const e = eventOf<OpenAIEvent>(delivery.message);
  switch (e.type) {
    case 'response.function_call_arguments.delta':
    case 'response.code_interpreter_call_code.delta':
    case 'response.custom_tool_call_input.delta':
    case 'response.mcp_call_arguments.delta':
    case 'response.output_text.delta':
    case 'response.refusal.delta':
    case 'response.reasoning_text.delta':
    case 'response.reasoning_summary_text.delta': {
      return readDelta(delivery, '/delta', e, (delta) => ({ ...e, delta }));
    }
    default: {
      return e;
    }
  }
};
