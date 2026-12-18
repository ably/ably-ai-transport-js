import type * as Anthropic from '@anthropic-ai/sdk/resources/messages';

import { createProviderAdapter } from '../core/adapter/agent-adapter.js';
import { type AgentAdapter, type AgentAdapterOptions, type ChannelWriter } from '../core/adapter/index.js';
import { type MessageWriter } from '../core/adapter/message-streams.js';
import { ANTHROPIC_MESSAGE_NAME, type AnthropicEvent } from './codec/events.js';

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
 * Write one event on a writer's message streams, as {@link anthropicAdapter}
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

/**
 * Create an agent adapter that publishes Anthropic Messages stream events and
 * input messages on a channel.
 *
 * Every event is published as it is, as the message `data`. Text, thinking
 * and tool input deltas share one message per content block, keyed by the
 * block's index: the block's first such delta opens the message, each later
 * one appends its text to that message's `delta.text`, `delta.thinking` or
 * `delta.partial_json`, and `content_block_stop` ends the stream.
 * `content_block_start` starts its index afresh: every message numbers its
 * blocks from 0, so when a block under the same index was cut off before its
 * stop, the deltas after the start open a new message, and the cut-off
 * message is left without an end. Signature and citation deltas are messages
 * of their own: the SDK's reducer sets a signature and collects citations
 * rather than joining text, and puts both on their block whatever order they
 * arrive in.
 *
 * The SDK yields `message_start` with the message it keeps building, so by
 * the time the adapter writes it, that message can hold blocks the adapter
 * sends as events of their own and the values a later `message_delta` wrote.
 * The adapter sends `content` as `[]`, as the API sends it. It sends the other
 * fields as they are, so `stop_reason` and `usage` can already hold their
 * final values; the `message_delta` that follows sets them again, so a
 * reducer builds the same message either way.
 * @param channel - The channel to publish on. An `Ably.RealtimeChannel` satisfies it.
 * @param options - See {@link AgentAdapterOptions}.
 * @returns The adapter.
 * @throws {Ably.ErrorInfo} `InvalidArgument` when a default header value is not a string, number, boolean or null.
 */
export const anthropicAdapter = (channel: ChannelWriter, options?: AgentAdapterOptions): AgentAdapter<AnthropicEvent> =>
  createProviderAdapter(channel, ANTHROPIC_MESSAGE_NAME, 'ai-transport-anthropic', writeEvent, options);

/**
 * The same function as {@link anthropicAdapter}.
 * @deprecated Use {@link anthropicAdapter}. Ably spells the term "adapter".
 */
export const anthropicAdaptor = anthropicAdapter;
