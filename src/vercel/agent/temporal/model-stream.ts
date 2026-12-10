import * as Ably from '@ably/pubsub-core';
import type * as AI from 'ai';

import { unsupportedRelayEvent } from '../../../core/agent/relay-adapter.js';
import { ErrorCode } from '../../../errors.js';
import { errorMessage, isRecord, stripUndefined } from '../../../utils.js';
import type { VercelCrossMajorChunk } from '../../events.js';

const MASKED_ERROR_TEXT = 'An error occurred.';

const PROVIDER_KIND_PATTERN = /^[^.]+\..+$/;

const decoder = new TextDecoder();

type ModelStreamPart = Record<string, unknown> & { type: string };

type TextEndCitations = Extract<AI.UIMessageChunk, { type: 'text-end' }> extends { citations?: infer C } ? C : never;

const malformed = (reason: string): Ably.ErrorInfo =>
  new Ably.ErrorInfo(`unable to write event; the model stream part ${reason}`, ErrorCode.InvalidArgument, 400);

const requiredString = (part: ModelStreamPart, key: string): string => {
  const value = part[key];
  if (typeof value !== 'string') throw malformed(`${part.type} has no string ${key}`);
  return value;
};

const optionalBoolean = (part: ModelStreamPart, key: string): boolean | undefined =>
  typeof part[key] === 'boolean' ? part[key] : undefined;

const metadataOf = (part: ModelStreamPart): AI.ProviderMetadata | undefined =>
  // CAST: provider metadata is JSON keyed by provider; the AI SDK's own type
  // is that shape, which a record check is as far as the wire can be checked.
  isRecord(part.providerMetadata) ? (part.providerMetadata as AI.ProviderMetadata) : undefined;

const citationsOf = (part: ModelStreamPart): TextEndCitations | undefined => {
  const { citations } = part;
  if (!Array.isArray(citations) || !citations.every((citation) => isRecord(citation))) return undefined;
  // CAST: citations are JSON from the wire in the provider's citation shape,
  // which a record check per citation is as far as it can be checked.
  return citations as TextEndCitations;
};

const inputEncodingOf = (part: ModelStreamPart): 'json' | 'text' | undefined =>
  part.inputEncoding === 'json' || part.inputEncoding === 'text' ? part.inputEncoding : undefined;

const isProviderKind = (kind: string): kind is `${string}.${string}` => PROVIDER_KIND_PATTERN.test(kind);

const kindOf = (part: ModelStreamPart): `${string}.${string}` => {
  const kind = requiredString(part, 'kind');
  if (!isProviderKind(kind)) throw malformed(`custom has a kind with no provider prefix: ${kind}`);
  return kind;
};

const toolCallChunk = (part: ModelStreamPart): AI.UIMessageChunk => {
  const toolName = requiredString(part, 'toolName');
  const raw = requiredString(part, 'input');
  const common = {
    toolCallId: requiredString(part, 'toolCallId'),
    toolName,
    providerExecuted: optionalBoolean(part, 'providerExecuted'),
    providerMetadata: metadataOf(part),
    dynamic: optionalBoolean(part, 'dynamic'),
  };
  let input: unknown;
  try {
    input = raw.trim() === '' ? {} : JSON.parse(raw);
  } catch (error) {
    return stripUndefined({
      type: 'tool-input-error' as const,
      ...common,
      dynamic: true,
      input: raw,
      errorText: `Invalid input for tool ${toolName}: ${errorMessage(error)}`,
    });
  }
  return stripUndefined({ type: 'tool-input-available' as const, ...common, input });
};

const toolResultChunk = (part: ModelStreamPart): AI.UIMessageChunk => {
  const toolCallId = requiredString(part, 'toolCallId');
  const providerExecuted = optionalBoolean(part, 'providerExecuted');
  if (part.isError === true) {
    const { result } = part;
    if (result === undefined) throw malformed('tool-result is an error with no result');
    return stripUndefined({
      type: 'tool-output-error' as const,
      toolCallId,
      errorText: typeof result === 'string' ? result : JSON.stringify(result),
      providerExecuted,
    });
  }
  return stripUndefined({
    type: 'tool-output-available' as const,
    toolCallId,
    output: part.result,
    providerExecuted,
    providerMetadata: metadataOf(part),
    preliminary: optionalBoolean(part, 'preliminary'),
    dynamic: optionalBoolean(part, 'dynamic'),
  });
};

const chunkOfPart = (part: ModelStreamPart): AI.UIMessageChunk | VercelCrossMajorChunk | undefined => {
  switch (part.type) {
    case 'text-start':
    case 'reasoning-start':
    case 'reasoning-end': {
      return stripUndefined({ type: part.type, id: requiredString(part, 'id'), providerMetadata: metadataOf(part) });
    }
    case 'text-end': {
      return stripUndefined({
        type: 'text-end' as const,
        id: requiredString(part, 'id'),
        citations: citationsOf(part),
        providerMetadata: metadataOf(part),
      });
    }
    case 'text-delta':
    case 'reasoning-delta': {
      return stripUndefined({
        type: part.type,
        id: requiredString(part, 'id'),
        delta: requiredString(part, 'delta'),
        providerMetadata: metadataOf(part),
      });
    }
    case 'tool-input-start': {
      return stripUndefined({
        type: 'tool-input-start' as const,
        toolCallId: requiredString(part, 'id'),
        toolName: requiredString(part, 'toolName'),
        inputEncoding: inputEncodingOf(part),
        providerExecuted: optionalBoolean(part, 'providerExecuted'),
        providerMetadata: metadataOf(part),
        dynamic: optionalBoolean(part, 'dynamic'),
      });
    }
    case 'tool-input-delta': {
      return {
        type: 'tool-input-delta',
        toolCallId: requiredString(part, 'id'),
        inputTextDelta: requiredString(part, 'delta'),
      };
    }
    case 'tool-call': {
      return toolCallChunk(part);
    }
    case 'tool-result': {
      return toolResultChunk(part);
    }
    case 'stream-start': {
      return { type: 'start-step' };
    }
    case 'finish': {
      return { type: 'finish-step' };
    }
    case 'error': {
      return { type: 'error', errorText: MASKED_ERROR_TEXT };
    }
    case 'tool-input-end':
    case 'response-metadata':
    case 'raw':
    case 'ping':
    case 'source': {
      return undefined;
    }
    case 'custom': {
      return stripUndefined({ type: 'custom' as const, kind: kindOf(part), providerMetadata: metadataOf(part) });
    }
    default: {
      throw unsupportedRelayEvent(`no chunk for model stream part type '${part.type}'`);
    }
  }
};

/**
 * The `UIMessageChunk` for one stream part of a model call, as Temporal's AI
 * SDK plugin (`@temporalio/vercel-ai-sdk`) publishes it to a Workflow Stream:
 * the chunk the AI SDK's `toUIMessageStream` gives for the same part. One
 * call is one step, so its `stream-start` opens a step and its `finish` ends
 * it. A `tool-call` becomes `tool-input-available` with its input parsed, an
 * input of nothing but whitespace being a call with no input, or a dynamic
 * `tool-input-error` when the input is not JSON, as the AI SDK reports an
 * invalid call. A `tool-result`, which only a tool the provider
 * runs produces, becomes `tool-output-available`, or `tool-output-error` when
 * it is an error. An `error` becomes an `error` chunk with the AI SDK's
 * default masked text, so a provider's error detail stays off the channel.
 *
 * Each part maps without reference to the parts before it or to the
 * workflow's tools, so the chunk carries only what its part carries: a text
 * block's `providerMetadata` is on the delta that brought it, a tool's chunks
 * carry `dynamic` only when the part does, and none carries a tool's `title`
 * or `toolMetadata`. The AI SDK's reducer keeps a part's metadata across
 * deltas, so the message it builds is the same.
 *
 * The part is read from the wire, so every field a chunk needs is checked.
 * @param bytes - The part, JSON encoded to bytes.
 * @returns The chunk, or `undefined` for a part the AI SDK gives no chunk for: `tool-input-end`, `response-metadata`, `raw`, `ping` and `source`.
 * @throws {Ably.ErrorInfo} `InvalidArgument` when the bytes are not JSON of an object with a string `type`, when the part lacks a field its chunk needs, such as the `result` of a `tool-result` that is an error, or when a `custom` part's `kind` has no provider prefix.
 * @throws {Ably.ErrorInfo} `InvalidArgument` that is the relay's unsupported event for a part of any other type, `file`, `reasoning-file` and `tool-approval-request` among them.
 */
export const chunkOfModelStreamPart = (bytes: Uint8Array): AI.UIMessageChunk | VercelCrossMajorChunk | undefined => {
  let part: unknown;
  try {
    part = JSON.parse(decoder.decode(bytes));
  } catch (error) {
    throw malformed(`is not JSON: ${errorMessage(error)}`);
  }
  if (!isRecord(part) || typeof part.type !== 'string') throw malformed('has no string type');
  // CAST: the check above narrows `type`, which TypeScript does not carry onto the record.
  return chunkOfPart(part as ModelStreamPart);
};
