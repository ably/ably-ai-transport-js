import type * as AI from 'ai';

import { createProviderAdapter } from '../core/adapter/agent-adapter.js';
import { type AgentAdapter, type AgentAdapterOptions, type ChannelWriter } from '../core/adapter/index.js';
import { type MessageWriter } from '../core/adapter/message-streams.js';
import { VERCEL_MESSAGE_NAME, type VercelEvent } from './codec/events.js';

const isDataChunk = (chunk: { type: string }): chunk is { type: `data-${string}`; transient?: boolean } =>
  chunk.type.startsWith('data-');

/**
 * Write one chunk on a writer's message streams, as {@link vercelAdapter}
 * writes it. The call that writes the chunk is made before this returns, so
 * chunks are written in the order of the calls.
 * @param out - The writes the chunk is made on: a writer's or a pipe's message streams, or one `send`.
 * @param chunk - The chunk.
 * @returns The write, which resolves with the serial of the message the chunk landed on and rejects as the message streams' `publish` and `append` do. `undefined`, with nothing written, for a chunk of a type the adapter does not know.
 */
export const writeChunk = (out: MessageWriter, chunk: VercelEvent): Promise<string> | undefined => {
  switch (chunk.type) {
    case 'text-start':
    case 'reasoning-start': {
      return out.publish(chunk, { starts: chunk.id });
    }
    case 'text-delta':
    case 'reasoning-delta': {
      return out.patch(chunk.id, chunk, [{ op: 'append', path: '/delta', data: chunk.delta }]);
    }
    case 'text-end':
    case 'reasoning-end': {
      return out.publish(chunk, { ends: chunk.id });
    }

    case 'tool-input-start': {
      return out.publish(chunk, { starts: chunk.toolCallId });
    }
    case 'tool-input-delta': {
      return out.patch(chunk.toolCallId, chunk, [
        { op: 'append', path: '/inputTextDelta', data: chunk.inputTextDelta },
      ]);
    }
    case 'tool-input-available':
    case 'tool-input-error': {
      return out.publish(chunk, { ends: chunk.toolCallId });
    }

    case 'user-message':
    case 'start':
    case 'start-step':
    case 'finish-step':
    case 'reset-step':
    case 'steering-message':
    case 'finish':
    case 'abort':
    case 'error':
    case 'message-metadata':
    case 'tool-output-available':
    case 'tool-output-error':
    case 'tool-output-denied':
    case 'tool-approval-request':
    case 'tool-approval-response':
    case 'file':
    case 'reasoning-file':
    case 'source-url':
    case 'source-document':
    case 'custom': {
      return out.publish(chunk);
    }

    default: {
      if (isDataChunk(chunk)) return out.publish(chunk, { ephemeral: chunk.transient === true });
      chunk satisfies never;
      return undefined;
    }
  }
};

/**
 * Create an agent adapter that publishes Vercel AI SDK `UIMessageChunk`s and
 * user messages on a channel, typed for the application's `UIMessage` generic
 * parameters. Every message is named `vercel-ai-sdk-ui-message` and carries
 * its chunk as `data`; a stream's deltas share one message, which a
 * subscriber receives as a `message.create` and then `message.patch`es.
 *
 * Every chunk is published as it is, as the message `data`. Three chunk types
 * stream: `text-delta`, `reasoning-delta` and `tool-input-delta`. The first
 * delta of a stream opens a message under the stream id or tool call id, and
 * each later one appends its text to that message's `delta` or
 * `inputTextDelta`. The start chunk before them and the end chunk after them
 * are messages of their own, and the end chunk ends the stream. The start
 * chunk starts its stream afresh: providers reuse part ids across responses,
 * so when a stream under the same id was cut off before its end chunk, the
 * deltas after the start open a new message, and the cut-off message is left
 * without an end.
 * `tool-input-available` and `tool-input-error` each end a tool input
 * stream; the SDK emits `tool-input-available` straight from a `tool-call`
 * when a provider does not stream tool input, so it ends the stream when
 * there is one.
 *
 * History holds a stream's message as one delta chunk carrying all of the
 * text, with the first delta's other fields, so a subscriber that reads
 * history, or that joins late, reads one delta where a live subscriber read
 * many. A transient `data-*` part is published ephemeral, so it reaches
 * subscribers and stays out of history.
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
  createProviderAdapter<VercelEvent<TMetadata, TDataParts, TTools>>(
    channel,
    VERCEL_MESSAGE_NAME,
    'ai-transport-vercel',
    writeChunk,
    options,
  );

/**
 * The same function as {@link vercelAdapter}.
 * @deprecated Use {@link vercelAdapter}. Ably spells the term "adapter".
 */
export const vercelAdaptor = vercelAdapter;
