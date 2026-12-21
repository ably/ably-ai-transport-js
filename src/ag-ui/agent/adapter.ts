import type * as AGUI from '@ag-ui/core';

import { createProviderAdapter } from '../../core/agent/agent-adapter.js';
import { type AgentAdapter, type AgentAdapterOptions, type ChannelWriter } from '../../core/agent/index.js';
import { AG_UI_MESSAGE_NAME } from '../events.js';
import { writeEvent } from '../write.js';

/**
 * Create an agent adapter that publishes AG-UI events on a channel.
 *
 * Every event is published as it is, as the message `data`. Three event types
 * stream: `TEXT_MESSAGE_CONTENT` under `text:{messageId}`, `TOOL_CALL_ARGS`
 * under `tool:{toolCallId}` and `REASONING_MESSAGE_CONTENT` under
 * `reasoning:{messageId}`. The first content event of a stream opens a
 * message, each later one appends its text to that message's `delta`, and the
 * matching `*_END` is a message of its own that ends the stream. The matching
 * `*_START` starts its stream afresh: when a stream under the same id was cut
 * off before its `*_END`, the content events after the start open a new
 * message, and the cut-off message is left without an end. The prefixes keep
 * the streams that share one id apart: a text message and a reasoning message
 * can share a `messageId`.
 *
 * History holds a stream's message as one content event carrying all of the
 * text, with the first event's other fields. A subscriber that reads history,
 * or that joins late, reads one content event, without the later events'
 * `timestamp`, `metadata` and `rawEvent`.
 *
 * The `*_CHUNK` events are messages of their own, one per chunk, and nothing
 * appends to them. A chunk stream does not have an end event to settle its
 * appends before the messages after it, and a publish can reach a subscriber
 * ahead of an append still in flight, so an appended chunk could arrive after
 * the chunk or `RUN_FINISHED` that followed it. `transformChunks` in
 * `@ag-ui/client` reads chunks in order, and would close or refuse the
 * stream. An agent that wants a stream compacted into one message can emit
 * the START, CONTENT and END events instead.
 *
 * The adapter does not publish `MESSAGES_SNAPSHOT`. It repeats the whole
 * conversation and grows with every run past the Ably message size limit, and
 * a client loads its conversation from the application's store and joins the
 * channel at a run boundary instead.
 *
 * The adapter does not check sizes, so an event larger than the Ably message
 * size limit fails its publish. A caller that wants the `runId` on every
 * message of a run can pass it in the `headers` of the run's `pipe`.
 * @param channel - The channel to publish on. An `Ably.RealtimeChannel` satisfies it.
 * @param options - See {@link AgentAdapterOptions}.
 * @returns The adapter.
 * @throws {Ably.ErrorInfo} `InvalidArgument` when a default header value is not a string, number, boolean or null.
 */
export const agUiAdapter = (channel: ChannelWriter, options?: AgentAdapterOptions): AgentAdapter<AGUI.Event> =>
  createProviderAdapter(channel, AG_UI_MESSAGE_NAME, 'ai-transport-ag-ui', writeEvent, options);

/**
 * The same function as {@link agUiAdapter}.
 * @deprecated Use {@link agUiAdapter}. Ably spells the term "adapter".
 */
export const agUiAdaptor = agUiAdapter;
