import { type AgentAdapter, type AgentAdapterOptions, type ChannelWriter } from '../../core/agent/index.js';
import { MessageStreams } from '../../core/agent/message-streams.js';
import { pipe } from '../../core/agent/pipe.js';
import { isRecord } from '../../utils.js';
import { OPENAI_MESSAGE_NAME, type OpenAIEvent } from '../events.js';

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
 * Create an agent adapter that publishes OpenAI Responses stream events and
 * input items on a channel.
 *
 * Every event is published as the message `data`. Several event types
 * stream: the first delta of a stream opens a message, each later one appends
 * its text to that message's `delta`, and the event that opens a stream and
 * the `*.done` that closes it are messages of their own. Four streams are
 * keyed by the item id: a function call's `arguments`, a code interpreter
 * call's `code`, a custom tool call's `input` and an MCP call's `arguments`.
 * A content part is keyed by item id and content index, and the
 * `output_text`, `refusal` and `reasoning_text` deltas grow it until the
 * matching `*.done`. A reasoning summary is keyed by item id and summary
 * index, and its text deltas grow it until `reasoning_summary_text.done`.
 * The event that opens a stream (`output_item.added`, `content_part.added`,
 * `reasoning_summary_part.added`) starts its key afresh: when a stream under
 * the same key was cut off before its `*.done`, the deltas after the opener
 * open a new message, and the cut-off message is left without an end.
 *
 * History holds a stream's message as one delta event carrying all of the
 * text, with the first delta's other fields. A subscriber that reads history,
 * or that joins late, reads one delta event where a live subscriber read
 * many.
 *
 * Text that streamed as deltas goes on the channel once. The Responses API
 * repeats it four more times: a stream's `*.done` carries the joined text,
 * the events that mark streaming as ended (`content_part.done` and
 * `reasoning_summary_part.done`) carry the finished part,
 * `response.output_item.done` carries the finished item with its content, and
 * the terminal event carries the whole response with every item in it. The
 * adapter sends each of those text fields as an empty string: a closer's text
 * field, a finished part's `text` or `refusal`, and a finished item's streamed
 * fields (a function call's `arguments`, a code interpreter call's `code`, a
 * custom tool call's `input`, an MCP call's `arguments`, a message part's
 * `text` or `refusal`, a reasoning item's summary and content text). It sends
 * the terminal response's `output` as `[]`. Fields the deltas could not carry
 * travel as they are: a part's `annotations` and `logprobs`, a reasoning
 * item's `encrypted_content`, the response's `usage` and `status`. A
 * subscriber that wants the finished text merges the deltas it already
 * received.
 *
 * `response.created`, `response.in_progress` and `response.queued` publish
 * nothing: they carry a response with no output yet. Every other event is a
 * message of its own, with the repeats above sent empty inside it. That
 * includes the audio deltas, the audio transcript deltas and a partial image:
 * they name no item to key a stream on, and a base64 chunk is not joined onto
 * another, so each is its own message.
 * @param channel - The channel to publish on. An `Ably.RealtimeChannel` satisfies it.
 * @param options - See {@link AgentAdapterOptions}.
 * @returns The adapter, which writes one stream of events, such as one response. Create one for each.
 * @throws {Ably.ErrorInfo} `InvalidArgument` when a header value is not a string, number, boolean or null, when the handoff is not one an adapter gave out, or when it names a stream and the channel has no `getMessage`.
 */
export const openaiAdapter = (channel: ChannelWriter, options?: AgentAdapterOptions): AgentAdapter<OpenAIEvent> => {
  const out = new MessageStreams(channel, OPENAI_MESSAGE_NAME, 'ai-transport-openai', options);
  const write = async (e: OpenAIEvent): Promise<string | undefined> => {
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
        return out.append(e.item_id, e, '/delta', e.delta);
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
        return out.append(contentSlot(e), e, '/delta', e.delta);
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
        return out.append(summarySlot(e), e, '/delta', e.delta);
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
        throw out.unknownEvent(type);
      }
    }
  };
  return {
    write,
    pipe: async (source, pipeOptions) => pipe(source, write, out, pipeOptions),
    flush: async () => out.flush(),
    close: async () => out.close(),
    abort: () => {
      out.abort();
    },
    [Symbol.asyncDispose]: async () => out[Symbol.asyncDispose](),
  };
};

/**
 * The same function as {@link openaiAdapter}.
 * @deprecated Use {@link openaiAdapter}. Ably spells the term "adapter".
 */
export const openaiAdaptor = openaiAdapter;
