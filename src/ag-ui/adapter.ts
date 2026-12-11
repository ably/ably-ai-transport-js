import type * as AGUI from '@ag-ui/core';

import { createProviderAdapter } from '../core/legacy-adapter/agent-adapter.js';
import { type AgentAdapter, type AgentAdapterOptions, type ChannelWriter } from '../core/legacy-adapter/index.js';
import { agui } from './codec/index.js';

/**
 * Create an agent adapter that publishes AG-UI events on a channel.
 * @param channel - The channel to publish on. An `Ably.RealtimeChannel` satisfies it.
 * @param options - See {@link AgentAdapterOptions}.
 * @returns The adapter.
 * @throws {Ably.ErrorInfo} `InvalidArgument` when a default header value is not a string, number, boolean or null.
 */
export const agUiAdapter = (channel: ChannelWriter, options?: AgentAdapterOptions): AgentAdapter<AGUI.Event> =>
  createProviderAdapter(channel, agui, 'ai-transport-ag-ui', options);

/**
 * The same function as {@link agUiAdapter}.
 * @deprecated Use {@link agUiAdapter}. Ably spells the term "adapter".
 */
export const agUiAdaptor = agUiAdapter;
