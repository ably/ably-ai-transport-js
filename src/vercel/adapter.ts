import type * as AI from 'ai';

import { createProviderAdapter } from '../core/legacy-adapter/agent-adapter.js';
import { type AgentAdapter, type AgentAdapterOptions, type ChannelWriter } from '../core/legacy-adapter/index.js';
import type { VercelEvent } from './codec/events.js';
import { createVercelCodec } from './codec/index.js';

/**
 * Create an agent adapter that publishes Vercel AI SDK `UIMessageChunk`s and
 * user messages on a channel, typed for the application's `UIMessage` generic
 * parameters.
 * @template TMetadata - Per-message metadata type.
 * @template TDataParts - Custom data-part types.
 * @template TTools - Tool set typing the user message's tool parts.
 * @param channel - The channel to publish on. An `Ably.RealtimeChannel` satisfies it.
 * @param options - See {@link AgentAdapterOptions}.
 * @returns The adapter.
 * @throws {Ably.ErrorInfo} `InvalidArgument` when a default header value is not a string, number, boolean or null.
 */
export const vercelAdapter = <
  TMetadata = unknown,
  TDataParts extends AI.UIDataTypes = AI.UIDataTypes,
  TTools extends AI.UITools = AI.UITools,
>(
  channel: ChannelWriter,
  options?: AgentAdapterOptions,
): AgentAdapter<VercelEvent<TMetadata, TDataParts, TTools>> =>
  createProviderAdapter(channel, createVercelCodec<TMetadata, TDataParts, TTools>(), 'ai-transport-vercel', options);

/**
 * The same function as {@link vercelAdapter}.
 * @deprecated Use {@link vercelAdapter}. Ably spells the term "adapter".
 */
export const vercelAdaptor = vercelAdapter;
