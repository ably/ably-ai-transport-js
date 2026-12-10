import type * as AI from 'ai';

import type { AgentAdapterOptions, FlushResult, WriterHandoff } from '../../../core/agent/agent-adapter.js';
import { prepareHeaders } from '../../../core/agent/headers.js';
import { MessageStreams } from '../../../core/agent/message-streams.js';
import {
  type RelayAdapterFactory,
  type RelayAdapterOptions,
  type RelayAdapterResult,
  type RelayJsonValue,
  unsupportedRelayEvent,
} from '../../../core/agent/relay-adapter.js';
import { LogLevel, makeLogger } from '../../../logger.js';
import { errorMessage, isRecord, settled } from '../../../utils.js';
import { VERCEL_MESSAGE_NAME, type VercelEvent } from '../../events.js';
import { writeChunk } from '../adapter.js';
import { chunkOfModelStreamPart } from './model-stream.js';

const handoffOption = (handoff: RelayJsonValue | null): Pick<AgentAdapterOptions, 'handoff'> =>
  // CAST: the handoff is JSON read back from workflow history, which no type
  // narrows to a WriterHandoff; the message streams check its shape when they are created.
  handoff === null ? {} : { handoff: handoff as unknown as WriterHandoff };

const relayResult = ({ handoff }: FlushResult): RelayAdapterResult =>
  handoff.streams.length === 0
    ? // eslint-disable-next-line unicorn/no-null -- the relay's contract names null as the handoff that carries nothing
      { handoff: null }
    : { handoff: { streams: handoff.streams } };

const chunkOf = (data: VercelEvent | Uint8Array): VercelEvent | undefined => {
  if (data instanceof Uint8Array) return chunkOfModelStreamPart(data);
  const type: unknown = isRecord(data) ? data.type : undefined;
  if (typeof type !== 'string') throw unsupportedRelayEvent(`unknown type '${String(type)}'`);
  return data;
};

/**
 * Create the relay adapter factory for an agent workflow that streams its
 * model calls through Temporal's AI SDK plugin (`@temporalio/vercel-ai-sdk`),
 * for the Pub/Sub SDK's relay (`AblyRelayPlugin` in
 * `@ably/pubsub-server/temporal`). Its adapter writes each event as a
 * {@link vercelAdapter} writes the chunk, so the channel carries the messages
 * that adapter publishes, and a client reads the reply with
 * `createChatTransport()`.
 * Register it under a name in the plugin's `adapters`, and name that adapter
 * in the route whose topics carry the plugin's `streamingTopic` and the
 * workflow's own chunks:
 *
 * ```ts
 * new AblyRelayPlugin({ pool, adapters: { vercel: vercelTemporalRelayAdapter() } });
 * ```
 *
 * A route's events can be of two kinds, told apart by their data:
 *
 * - An event published as bytes is a model stream part, as the plugin's
 *   streaming model Activity publishes each part of a call to its
 *   `streamingTopic`. It is written as the chunk `toUIMessageStream` gives
 *   for it: text, reasoning and tool input stream, a tool call becomes
 *   `tool-input-available`, the call's `stream-start` and `finish` open and
 *   end a step, and an `error` becomes an `error` chunk with the AI SDK's
 *   default masked text. A part the AI SDK gives no chunk for, such as
 *   `response-metadata`, writes nothing. Each part maps without reference to
 *   the parts before it or to the workflow's tools: a text block's
 *   `providerMetadata` is on the delta that brought it, and a tool's chunks
 *   carry no `title` or `toolMetadata`.
 * - An event the workflow published as an object is a {@link VercelEvent},
 *   written as it is. Only its `type` is checked: the relay does not check
 *   what a workflow publishes, and a chunk of a known type that lacks a field
 *   is written as it stands. The plugin publishes no chunk that opens or ends a
 *   reply, so the workflow publishes the reply's `start` and `finish`, and
 *   any chunk it makes itself, such as a tool's output. They share the
 *   route, and so the adapter, with the model's parts, which keeps them in
 *   the order the workflow published them.
 *
 * An event of a type the adapter cannot write, an object whose `type` is not
 * a {@link VercelEvent}'s or a model part with no chunk here (`file`, say, or
 * a type newer than this package), throws an `InvalidArgument` that carries
 * `type: 'AblyRelayUnsupportedEvent'`, which asks the relay to skip that one
 * event, log it and count it, and carry on with the next.
 *
 * `write` hands the event's write over without waiting for the channel, which
 * keeps the order of the calls. Once the channel has refused a write, the
 * adapter has stopped: each `write` called after that throws the channel's
 * error, and `flush` and `close` reject with it.
 *
 * Each activity attempt writes through an adapter of its own, and the relay's
 * checkpoints carry that adapter's handoff, so a stream a checkpoint or a
 * retry cuts carries on in the same message. A retried relay activity writes
 * the events since the last checkpoint again, and a retried model Activity
 * publishes its parts again after the failed attempt's, so a subscriber can
 * read text twice.
 * @template TMetadata - Per-message metadata type.
 * @template TDataParts - Custom data-part types.
 * @template TTools - Tool set typing the user message's tool parts.
 * @param options - See {@link RelayAdapterOptions}.
 * @returns The factory. Its adapter's `write` throws `InvalidArgument` for bytes that are not a JSON stream part with a string `type`, or a part lacking a field its chunk needs, which the relay does not skip.
 * @throws {Ably.ErrorInfo} `InvalidArgument` when a header value is not a string, number, boolean or null.
 */
export const vercelTemporalRelayAdapter = <
  TMetadata = unknown,
  TDataParts extends AI.UIDataTypes = AI.UIDataTypes,
  TTools extends AI.UITools = AI.UITools,
>(
  options: RelayAdapterOptions = {},
): RelayAdapterFactory<VercelEvent<TMetadata, TDataParts, TTools> | Uint8Array> => {
  prepareHeaders(options.headers);
  const logger = (options.logger ?? makeLogger({ logLevel: LogLevel.Silent })).withContext({
    component: 'RelayAdapter',
  });

  const factory: RelayAdapterFactory<VercelEvent | Uint8Array> = (channel, handoff) => {
    logger.trace('RelayAdapter();', { adopting: handoff !== null });
    const out = new MessageStreams(channel, VERCEL_MESSAGE_NAME, 'ai-transport-vercel', {
      ...options,
      logger,
      ...handoffOption(handoff),
    });

    return {
      write: ({ topic, offset, data }) => {
        logger.trace('RelayAdapter.write();', { topic, offset });
        if (out.stopped !== undefined) throw out.stopped;
        try {
          const chunk = chunkOf(data);
          if (chunk === undefined) {
            logger.debug('RelayAdapter.write(); nothing to write for the event', { topic, offset });
            return;
          }
          const written = writeChunk(out, chunk);
          if (written === undefined) throw unsupportedRelayEvent(`unknown type '${chunk.type}'`);
          // Not awaited: the relay's `write` returns nothing. A failed write
          // stops the adapter, which the next `write` throws and `flush` and
          // `close` reject with.
          void settled(written);
        } catch (error) {
          logger.error('RelayAdapter.write(); the event cannot be written', {
            topic,
            offset,
            error: errorMessage(error),
          });
          throw error;
        }
      },
      flush: async () => {
        logger.trace('RelayAdapter.flush();');
        return relayResult(await out.flush());
      },
      close: async () => {
        logger.trace('RelayAdapter.close();');
        return relayResult(await out.close());
      },
      abort: () => {
        logger.trace('RelayAdapter.abort();');
        out.abort();
      },
    };
  };
  return factory;
};
