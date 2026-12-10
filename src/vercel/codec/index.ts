/**
 * The Vercel AI SDK codec: one row per `UIMessageChunk` type, plus the
 * `user-message` a client publishes to start a turn.
 *
 * Three chunk types stream: `text-delta`, `reasoning-delta` and
 * `tool-input-delta`. Their deltas are appended to a single message: each
 * delta carries its text as the message `data` and the rest of the chunk as
 * `fields`, the first delta publishes the message under the stream id or tool
 * call id, and the rest append to it. The start chunk before them and the
 * end chunk after them are plain publishes of their own; the start chunk
 * starts the key afresh, since providers reuse part ids across responses, and
 * the end chunk ends the key. `tool-input-available` is the closer of a tool input stream;
 * the SDK emits it straight from a `tool-call` when a provider does not
 * stream tool input, so it ends the key when there is one.
 *
 * Ably's append replaces the stored `extras` with the extras from the last
 * append operation. So when history returns the message the deltas built, it
 * carries the last delta's fields and the whole text as its `data`, and a
 * subscriber that reads history, or that joins late, decodes one delta
 * carrying all of the text where a live subscriber decoded many.
 *
 * Every other chunk is a plain publish that nothing appends to, so it travels
 * whole as the message `data`, an object, with no fields. A `user-message`
 * carries the `UIMessage` a client publishes. A transient `data-*` part is
 * published ephemeral, so it reaches subscribers and stays out of history.
 * No row writes Ably `headers`: every field a chunk carries is a chunk field.
 */

import * as Ably from '@ably/pubsub-core';
import type * as AI from 'ai';

import type { Codec, DecodedRow, EventRow } from '../../core/codec/index.js';
import { defineCodec } from '../../core/codec/index.js';
import { ErrorCode } from '../../errors.js';
import type { VercelEvent } from '../events.js';

/** The codec's id. */
const CODEC_ID = 'vercel-ai-sdk-ui-message';

type Row<T extends VercelEvent['type']> = EventRow<VercelEvent, T>;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

const asString = (value: unknown): string => (typeof value === 'string' ? value : '');

/**
 * Rebuild an event from the body a plain publish carried and the type the
 * builder matched. The body carries a `type` of its own, since encode sends
 * the whole chunk; the builder's is the one that picked the row, so it is the
 * one used.
 * @param body - The row body.
 * @param body.data - The chunk, as the message body.
 * @param body.type - The type the builder matched.
 * @returns The event.
 * @throws {Ably.ErrorInfo} `InvalidArgument` when the body is not an object.
 */
const event = ({ data, type }: DecodedRow): VercelEvent => {
  if (!isRecord(data)) {
    throw new Ably.ErrorInfo(`unable to decode ${type}; data is not an object`, ErrorCode.InvalidArgument, 400);
  }
  // CAST: trust boundary of what was received on the wire. data is the chunk's own fields, and entire record is VercelEvent
  return { ...data, type } as VercelEvent;
};

/**
 * The row of a chunk that travels whole as the message body.
 * @returns The row.
 */
const plain = <T extends VercelEvent['type']>(): Row<T> => ({
  encode: (e) => ({ data: e }),
  decode: event,
});

/**
 * Whether `data` is a `UIMessage`: the checks a reducer relies on before it
 * reads anything else.
 * @param data - The delivered `data`.
 * @returns True when the shape is a message.
 */
const isUIMessage = (data: unknown): data is AI.UIMessage =>
  isRecord(data) && typeof data.id === 'string' && typeof data.role === 'string' && Array.isArray(data.parts);

/**
 * Build the Vercel codec, typed for a consumer's `UIMessage` generic
 * parameters.
 * @template TMetadata - Per-message metadata type.
 * @template TDataParts - Custom data-part types.
 * @template TTools - Tool set typing the user message's tool parts.
 * @returns The codec.
 */
export const createVercelCodec = <
  TMetadata = unknown,
  TDataParts extends AI.UIDataTypes = AI.UIDataTypes,
  TTools extends AI.UITools = AI.UITools,
>(): Codec<VercelEvent<TMetadata, TDataParts, TTools>> => {
  const codec = defineCodec({
    id: CODEC_ID,
    typeOf: (e: VercelEvent) => e.type,
    events: {
      // Streams: the start is a plain publish that starts the key afresh, each
      // delta appends its text as `data` under the key with the rest of the
      // chunk as `fields` (the first one opening the message), and the end is
      // a plain publish that ends the key. Providers reuse part ids across
      // responses, so a start begins a new message even when an earlier
      // stream under the id never ended.
      'text-start': { encode: (e) => ({ data: e, starts: e.id }), decode: event },
      'text-delta': {
        encode: ({ delta, ...rest }) => ({ data: delta, fields: rest, append: rest.id }),
        // CAST: trust boundary of what was received on the wire. delta is string data, and entire record is VercelEvent
        decode: ({ data, fields, type }) => ({ ...fields, type, delta: asString(data) }) as VercelEvent,
      },
      'text-end': {
        encode: (e) => ({ data: e, ends: e.id }),
        decode: event,
      },
      'reasoning-start': { encode: (e) => ({ data: e, starts: e.id }), decode: event },
      'reasoning-delta': {
        encode: ({ delta, ...rest }) => ({ data: delta, fields: rest, append: rest.id }),
        // CAST: trust boundary of what was received on the wire. delta is string data, and entire record is VercelEvent
        decode: ({ data, fields, type }) => ({ ...fields, type, delta: asString(data) }) as VercelEvent,
      },
      'reasoning-end': {
        encode: (e) => ({ data: e, ends: e.id }),
        decode: event,
      },
      'tool-input-start': { encode: (e) => ({ data: e, starts: e.toolCallId }), decode: event },
      'tool-input-delta': {
        encode: ({ inputTextDelta, ...rest }) => ({ data: inputTextDelta, fields: rest, append: rest.toolCallId }),
        // CAST: trust boundary of what was received on the wire. inputTextDelta is string data, and entire record is VercelEvent
        decode: ({ data, fields, type }) => ({ ...fields, type, inputTextDelta: asString(data) }) as VercelEvent,
      },
      'tool-input-available': {
        // The SDK emits this with no start when a provider does not stream
        // tool input; it ends the key when one is live.
        encode: (e) => ({ data: e, ends: e.toolCallId }),
        decode: event,
      },
      'tool-input-error': {
        encode: (e) => ({ data: e, ends: e.toolCallId }),
        decode: event,
      },

      // A data part travels whole like any other chunk; a transient one is
      // published ephemeral.
      'tool-output-available': plain(),
      'data-*': {
        encode: (e) => (e.transient === true ? { data: e, ephemeral: true } : { data: e }),
        decode: event,
      },
      'user-message': {
        encode: (e) => ({ data: e.message }),
        decode: (m) => {
          const data: unknown = m.data;
          if (!isUIMessage(data)) {
            throw new Ably.ErrorInfo(
              'unable to decode user-message; data is not a UIMessage',
              ErrorCode.InvalidArgument,
              400,
            );
          }
          return { type: 'user-message', message: data };
        },
      },

      // Everything else travels whole.
      start: plain(),
      'start-step': plain(),
      'finish-step': plain(),
      'reset-step': plain(),
      'steering-message': plain(),
      finish: plain(),
      abort: plain(),
      error: plain(),
      'message-metadata': plain(),
      file: plain(),
      'reasoning-file': plain(),
      'source-url': plain(),
      'source-document': plain(),
      custom: plain(),
      'tool-output-error': plain(),
      'tool-output-denied': plain(),
      'tool-approval-request': plain(),
      'tool-approval-response': plain(),
    },
  });
  // CAST: the rows encode and decode identically for every instantiation of
  // the UIMessage generics, which refine `messageMetadata`, data parts and
  // tool parts at the type level only, so one codec value serves them all.
  return codec as Codec<VercelEvent<TMetadata, TDataParts, TTools>>;
};
