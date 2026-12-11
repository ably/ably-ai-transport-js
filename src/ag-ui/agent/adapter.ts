import type * as AGUI from '@ag-ui/core';

import { createProviderAdapter } from '../../core/agent/agent-adapter.js';
import { type AgentAdapter, type AgentAdapterOptions, type ChannelWriter } from '../../core/agent/index.js';
import { type MessageWriter } from '../../core/agent/message-streams.js';
import { AG_UI_MESSAGE_NAME, type PlainTyped } from '../events.js';

/**
 * Write one event on a writer's message streams, as {@link agUiAdapter}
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
