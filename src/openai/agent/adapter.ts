import { createProviderAdapter } from '../../core/agent/agent-adapter.js';
import { type AgentAdapter, type AgentAdapterOptions, type ChannelWriter } from '../../core/agent/index.js';
import { OPENAI_MESSAGE_NAME, type OpenAIEvent } from '../events.js';
import { writeEvent } from '../write.js';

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
 * @returns The adapter.
 * @throws {Ably.ErrorInfo} `InvalidArgument` when a default header value is not a string, number, boolean or null.
 */
export const openaiAdapter = (channel: ChannelWriter, options?: AgentAdapterOptions): AgentAdapter<OpenAIEvent> =>
  createProviderAdapter(channel, OPENAI_MESSAGE_NAME, 'ai-transport-openai', writeEvent, options);

/**
 * The same function as {@link openaiAdapter}.
 * @deprecated Use {@link openaiAdapter}. Ably spells the term "adapter".
 */
export const openaiAdaptor = openaiAdapter;
