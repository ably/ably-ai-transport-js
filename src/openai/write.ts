import type { MessageWriter } from '../core/format.js';
import { isRecord } from '../utils.js';
import type { OpenAIEvent } from './events.js';

const emptied = (record: Record<string, unknown>, ...fields: string[]): Record<string, unknown> => {
  const copy = { ...record };
  for (const field of fields) {
    if (typeof copy[field] === 'string') copy[field] = '';
  }
  return copy;
};

const emptiedPart = (part: unknown): unknown => (isRecord(part) ? emptied(part, 'text', 'refusal') : part);

const emptiedParts = (parts: unknown): unknown =>
  Array.isArray(parts) ? parts.map((part: unknown) => emptiedPart(part)) : parts;

const withoutRepeatedContent = (item: unknown): unknown => {
  if (!isRecord(item)) return item;
  switch (item.type) {
    case 'function_call':
    case 'mcp_call': {
      return emptied(item, 'arguments');
    }
    case 'code_interpreter_call': {
      return emptied(item, 'code');
    }
    case 'custom_tool_call': {
      return emptied(item, 'input');
    }
    case 'message': {
      return { ...item, content: emptiedParts(item.content) };
    }
    case 'reasoning': {
      const copy = { ...item };
      if ('summary' in item) copy.summary = emptiedParts(item.summary);
      if ('content' in item) copy.content = emptiedParts(item.content);
      return copy;
    }
    default: {
      return item;
    }
  }
};

const withoutOutput = (response: unknown): unknown =>
  isRecord(response) && Array.isArray(response.output) ? { ...response, output: [] } : response;

const contentSlot = (e: { item_id: string; content_index: number }): string =>
  `${e.item_id}:${String(e.content_index)}`;

const summarySlot = (e: { item_id: string; summary_index: number }): string =>
  `${e.item_id}:summary:${String(e.summary_index)}`;

/**
 * Write one event on a writer's message streams, as `openaiAdapter`
 * writes it.
 * @param out - The writes the event is made on.
 * @param e - The event.
 * @returns The write, or `undefined`, with nothing written, for an event of a type the adapter does not know.
 */
export const writeEvent = (out: MessageWriter, e: OpenAIEvent): Promise<string | undefined> | undefined => {
  const type: string = e.type;
  switch (e.type) {
    case 'response.created':
    case 'response.in_progress':
    case 'response.queued': {
      return out.skip(type);
    }
    case 'response.completed':
    case 'response.incomplete':
    case 'response.failed': {
      return out.publish({ ...e, response: withoutOutput(e.response) });
    }

    case 'response.output_item.added': {
      return out.publish(e, { starts: e.item.id });
    }
    case 'response.output_item.done': {
      return out.publish({ ...e, item: withoutRepeatedContent(e.item) });
    }

    case 'response.function_call_arguments.delta':
    case 'response.code_interpreter_call_code.delta':
    case 'response.custom_tool_call_input.delta':
    case 'response.mcp_call_arguments.delta': {
      return out.patch(e.item_id, e, [{ op: 'append', path: '/delta', data: e.delta }]);
    }
    case 'response.function_call_arguments.done':
    case 'response.mcp_call_arguments.done': {
      return out.publish({ ...e, arguments: '' }, { ends: e.item_id });
    }
    case 'response.code_interpreter_call_code.done': {
      return out.publish({ ...e, code: '' }, { ends: e.item_id });
    }
    case 'response.custom_tool_call_input.done': {
      return out.publish({ ...e, input: '' }, { ends: e.item_id });
    }

    case 'response.content_part.added': {
      return out.publish(e, { starts: contentSlot(e) });
    }
    case 'response.output_text.delta':
    case 'response.refusal.delta':
    case 'response.reasoning_text.delta': {
      return out.patch(contentSlot(e), e, [{ op: 'append', path: '/delta', data: e.delta }]);
    }
    case 'response.output_text.done':
    case 'response.reasoning_text.done': {
      return out.publish({ ...e, text: '' }, { ends: contentSlot(e) });
    }
    case 'response.refusal.done': {
      return out.publish({ ...e, refusal: '' }, { ends: contentSlot(e) });
    }
    case 'response.content_part.done':
    case 'response.reasoning_summary_part.done': {
      return out.publish({ ...e, part: emptiedPart(e.part) });
    }

    case 'response.reasoning_summary_part.added': {
      return out.publish(e, { starts: summarySlot(e) });
    }
    case 'response.reasoning_summary_text.delta': {
      return out.patch(summarySlot(e), e, [{ op: 'append', path: '/delta', data: e.delta }]);
    }
    case 'response.reasoning_summary_text.done': {
      return out.publish({ ...e, text: '' }, { ends: summarySlot(e) });
    }

    case 'error':
    case 'input':
    case 'response.output_text.annotation.added':
    case 'response.audio.delta':
    case 'response.audio.done':
    case 'response.audio.transcript.delta':
    case 'response.audio.transcript.done':
    case 'response.code_interpreter_call.completed':
    case 'response.code_interpreter_call.in_progress':
    case 'response.code_interpreter_call.interpreting':
    case 'response.file_search_call.completed':
    case 'response.file_search_call.in_progress':
    case 'response.file_search_call.searching':
    case 'response.image_generation_call.completed':
    case 'response.image_generation_call.generating':
    case 'response.image_generation_call.in_progress':
    case 'response.image_generation_call.partial_image':
    case 'response.mcp_call.completed':
    case 'response.mcp_call.failed':
    case 'response.mcp_call.in_progress':
    case 'response.mcp_list_tools.completed':
    case 'response.mcp_list_tools.failed':
    case 'response.mcp_list_tools.in_progress':
    case 'response.web_search_call.completed':
    case 'response.web_search_call.in_progress':
    case 'response.web_search_call.searching': {
      return out.publish(e);
    }

    default: {
      e satisfies never;
      return undefined;
    }
  }
};
