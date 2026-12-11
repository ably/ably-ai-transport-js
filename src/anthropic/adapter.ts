import { createProviderAdapter } from '../core/legacy-adapter/agent-adapter.js';
import { type AgentAdapter, type AgentAdapterOptions, type ChannelWriter } from '../core/legacy-adapter/index.js';
import type { AnthropicEvent } from './codec/events.js';
import { anthropic } from './codec/index.js';

/**
 * Create an agent adapter that publishes Anthropic Messages stream events and
 * input messages on a channel.
 * @param channel - The channel to publish on. An `Ably.RealtimeChannel` satisfies it.
 * @param options - See {@link AgentAdapterOptions}.
 * @returns The adapter.
 * @throws {Ably.ErrorInfo} `InvalidArgument` when a default header value is not a string, number, boolean or null.
 */
export const anthropicAdapter = (channel: ChannelWriter, options?: AgentAdapterOptions): AgentAdapter<AnthropicEvent> =>
  createProviderAdapter(channel, anthropic, 'ai-transport-anthropic', options);

/**
 * The same function as {@link anthropicAdapter}.
 * @deprecated Use {@link anthropicAdapter}. Ably spells the term "adapter".
 */
export const anthropicAdaptor = anthropicAdapter;
