import type * as Anthropic from '@anthropic-ai/sdk/resources/messages';

import type { MessageWriter } from '../core/format.js';
import type { AnthropicEvent } from './events.js';

const blockDelta = (out: MessageWriter, e: Anthropic.RawContentBlockDeltaEvent): Promise<string> | undefined => {
  const { delta } = e;
  const key = String(e.index);
  switch (delta.type) {
    case 'text_delta': {
      return out.patch(key, e, [{ op: 'append', path: '/delta/text', data: delta.text }]);
    }
    case 'thinking_delta': {
      return out.patch(key, e, [{ op: 'append', path: '/delta/thinking', data: delta.thinking }]);
    }
    case 'input_json_delta': {
      return out.patch(key, e, [{ op: 'append', path: '/delta/partial_json', data: delta.partial_json }]);
    }
    case 'signature_delta':
    case 'citations_delta': {
      return out.publish(e);
    }
    default: {
      delta satisfies never;
      return undefined;
    }
  }
};

/**
 * Write one event on a writer's message streams, as `anthropicAdapter`
 * writes it.
 * @param out - The writes the event is made on.
 * @param e - The event.
 * @returns The write, or `undefined`, with nothing written, for an event of a type the adapter does not know.
 */
export const writeEvent = (out: MessageWriter, e: AnthropicEvent): Promise<string | undefined> | undefined => {
  switch (e.type) {
    case 'message_start': {
      return out.publish({ ...e, message: { ...e.message, content: [] } });
    }
    case 'content_block_start': {
      return out.publish(e, { starts: String(e.index) });
    }
    case 'content_block_delta': {
      return blockDelta(out, e);
    }
    case 'content_block_stop': {
      return out.publish(e, { ends: String(e.index) });
    }

    case 'message_delta':
    case 'message_stop':
    case 'error':
    case 'input': {
      return out.publish(e);
    }

    default: {
      e satisfies never;
      return undefined;
    }
  }
};
