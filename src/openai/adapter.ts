import { createProviderAdapter } from '../core/legacy-adapter/agent-adapter.js';
import { type AgentAdapter, type AgentAdapterOptions, type ChannelWriter } from '../core/legacy-adapter/index.js';
import type { OpenAIEvent } from './codec/events.js';
import { openai } from './codec/index.js';

/**
 * Create an agent adapter that publishes OpenAI Responses stream events and
 * input items on a channel.
 * @param channel - The channel to publish on. An `Ably.RealtimeChannel` satisfies it.
 * @param options - See {@link AgentAdapterOptions}.
 * @returns The adapter.
 * @throws {Ably.ErrorInfo} `InvalidArgument` when a default header value is not a string, number, boolean or null.
 */
export const openaiAdapter = (channel: ChannelWriter, options?: AgentAdapterOptions): AgentAdapter<OpenAIEvent> =>
  createProviderAdapter(channel, openai, 'ai-transport-openai', options);

/**
 * The same function as {@link openaiAdapter}.
 * @deprecated Use {@link openaiAdapter}. Ably spells the term "adapter".
 */
export const openaiAdaptor = openaiAdapter;
