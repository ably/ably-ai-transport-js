import type * as AGUI from '@ag-ui/core';

import type { MessageWriter } from '../core/format.js';
import type { PlainTyped } from './events.js';

/**
 * Write one event on a writer's message streams, as `agUiAdapter`
 * writes it.
 * @param out - The writes the event is made on.
 * @param event - The event.
 * @returns The write, or `undefined`, with nothing written, for an event of a type the adapter does not know.
 */
export const writeEvent = (out: MessageWriter, event: AGUI.Event): Promise<string | undefined> | undefined => {
  const type: string = event.type;
  // CAST: the same event, its enum-typed `type` read as the string it holds
  // so the switch below narrows on it. See `PlainTyped`.
  const e = event as PlainTyped<AGUI.Event>;
  switch (e.type) {
    case 'TEXT_MESSAGE_START': {
      return out.publish(event, { starts: `text:${e.messageId}` });
    }
    case 'TEXT_MESSAGE_CONTENT': {
      return out.patch(`text:${e.messageId}`, event, [{ op: 'append', path: '/delta', data: e.delta }]);
    }
    case 'TEXT_MESSAGE_END': {
      return out.publish(event, { ends: `text:${e.messageId}` });
    }

    case 'TOOL_CALL_START': {
      return out.publish(event, { starts: `tool:${e.toolCallId}` });
    }
    case 'TOOL_CALL_ARGS': {
      return out.patch(`tool:${e.toolCallId}`, event, [{ op: 'append', path: '/delta', data: e.delta }]);
    }
    case 'TOOL_CALL_END': {
      return out.publish(event, { ends: `tool:${e.toolCallId}` });
    }

    case 'REASONING_MESSAGE_START': {
      return out.publish(event, { starts: `reasoning:${e.messageId}` });
    }
    case 'REASONING_MESSAGE_CONTENT': {
      return out.patch(`reasoning:${e.messageId}`, event, [{ op: 'append', path: '/delta', data: e.delta }]);
    }
    case 'REASONING_MESSAGE_END': {
      return out.publish(event, { ends: `reasoning:${e.messageId}` });
    }

    case 'MESSAGES_SNAPSHOT': {
      return out.skip(type);
    }

    case 'RUN_STARTED':
    case 'RUN_FINISHED':
    case 'RUN_ERROR':
    case 'STEP_STARTED':
    case 'STEP_FINISHED':
    case 'SUBAGENT_STARTED':
    case 'SUBAGENT_FINISHED':
    case 'SUBAGENT_ERROR':
    case 'TEXT_MESSAGE_CHUNK':
    case 'TOOL_CALL_CHUNK':
    case 'TOOL_CALL_RESULT':
    case 'REASONING_START':
    case 'REASONING_MESSAGE_CHUNK':
    case 'REASONING_END':
    case 'REASONING_ENCRYPTED_VALUE':
    case 'STATE_SNAPSHOT':
    case 'STATE_DELTA':
    case 'ACTIVITY_SNAPSHOT':
    case 'ACTIVITY_DELTA':
    case 'CUSTOM':
    case 'RAW': {
      return out.publish(event);
    }

    default: {
      e satisfies never;
      return undefined;
    }
  }
};
