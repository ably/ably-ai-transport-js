import * as AI from 'ai';
import * as AITest from 'ai/test';
import { describe, expect, it } from 'vitest';

import { ErrorCode } from '../../../../src/errors.js';
import { chunkOfModelStreamPart } from '../../../../src/vercel/agent/temporal/model-stream.js';
import type { VercelCrossMajorChunk } from '../../../../src/vercel/index.js';
import { foldWithProviderReducer } from '../../../helper/ui-message-fold.js';

const encoder = new TextEncoder();

/**
 * A model stream part as Temporal's AI SDK plugin publishes it: JSON, encoded to bytes.
 * @param part - The part.
 * @returns Its bytes.
 */
const bytesOf = (part: unknown): Uint8Array => encoder.encode(JSON.stringify(part));

const chunkOf = (part: unknown): AI.UIMessageChunk | VercelCrossMajorChunk | undefined =>
  chunkOfModelStreamPart(bytesOf(part));

const finishPart = {
  type: 'finish',
  usage: {
    inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 1, text: 1, reasoning: 0 },
  },
  finishReason: { unified: 'stop', raw: 'stop' },
};

/** A mock model that streams the parts it is given, as `ai/test`'s `MockLanguageModelV4` does. */
type MockModelConstructor = new (options: {
  doStream: { stream: ReadableStream<unknown> };
}) => Parameters<typeof AI.streamText>[0]['model'];

/** The standalone `toUIMessageStream`, over a `streamText` result's `stream`. */
type ToUIMessageStream = (options: {
  stream: ReadableStream<unknown>;
  tools?: AI.ToolSet;
}) => ReadableStream<AI.UIMessageChunk>;

// The plugin's parts are `LanguageModelV4` parts, which only releases with
// `MockLanguageModelV4` and the standalone `toUIMessageStream` speak. Both are
// read by name, so the suite compiles on every supported release and the
// comparison skips on one without them.
const testExports: Record<string, unknown> = { ...AITest };
const aiExports: Record<string, unknown> = { ...AI };
const { MockLanguageModelV4: mockModel } = testExports;
const { toUIMessageStream: standaloneToUIMessageStream } = aiExports;
const speaksV4 = typeof mockModel === 'function' && typeof standaloneToUIMessageStream === 'function';

/**
 * The chunks the AI SDK gives for one model call that streams `parts`: through
 * `streamText` with the workflow's tools and `toUIMessageStream`, as the
 * workflow would stream them if it could.
 * @param parts - The model call's stream parts.
 * @param tools - The workflow's tools.
 * @returns The chunks, without the `start` and `finish` the workflow publishes.
 */
const sdkChunksOf = async (parts: unknown[], tools: AI.ToolSet): Promise<AI.UIMessageChunk[]> => {
  // CAST: checked to be functions by `speaksV4`, which gates every caller.
  const Model = mockModel as MockModelConstructor;
  const toUIMessageStream = standaloneToUIMessageStream as ToUIMessageStream;
  const model = new Model({
    doStream: { stream: AITest.convertArrayToReadableStream(parts) },
  });
  const result = AI.streamText({ model, prompt: 'hi', tools });
  // Read by name, as above: the result's `stream` is on the same releases.
  const stream: unknown = Reflect.get(result, 'stream');
  if (!(stream instanceof ReadableStream)) throw new TypeError('streamText gave no stream');
  const chunks = await AITest.convertReadableStreamToArray(toUIMessageStream({ stream, tools }));
  return chunks.filter((chunk) => chunk.type !== 'start' && chunk.type !== 'finish');
};

describe('chunkOfModelStreamPart', () => {
  it.each([
    [
      { type: 'text-start', id: 't', providerMetadata: { openai: { itemId: 'i' } } },
      { type: 'text-start', id: 't', providerMetadata: { openai: { itemId: 'i' } } },
    ],
    [
      { type: 'text-delta', id: 't', delta: 'Hel' },
      { type: 'text-delta', id: 't', delta: 'Hel' },
    ],
    [
      { type: 'text-end', id: 't' },
      { type: 'text-end', id: 't' },
    ],
    [
      { type: 'custom', kind: 'anthropic.message_start', providerMetadata: { anthropic: { id: 'msg_1' } } },
      { type: 'custom', kind: 'anthropic.message_start', providerMetadata: { anthropic: { id: 'msg_1' } } },
    ],
    [
      { type: 'text-end', id: 't', citations: [{ type: 'url', url: 'https://example.com', citedText: 'London' }] },
      { type: 'text-end', id: 't', citations: [{ type: 'url', url: 'https://example.com', citedText: 'London' }] },
    ],
    [
      { type: 'tool-input-start', id: 'c1', toolName: 'weather', inputEncoding: 'yaml' },
      { type: 'tool-input-start', toolCallId: 'c1', toolName: 'weather' },
    ],
    [
      { type: 'reasoning-start', id: 'r' },
      { type: 'reasoning-start', id: 'r' },
    ],
    [
      { type: 'reasoning-delta', id: 'r', delta: 'hmm' },
      { type: 'reasoning-delta', id: 'r', delta: 'hmm' },
    ],
    [
      { type: 'reasoning-end', id: 'r' },
      { type: 'reasoning-end', id: 'r' },
    ],
    [
      {
        type: 'tool-input-start',
        id: 'c1',
        toolName: 'weather',
        providerExecuted: true,
        inputEncoding: 'text',
        title: 'Weather',
      },
      {
        type: 'tool-input-start',
        toolCallId: 'c1',
        toolName: 'weather',
        providerExecuted: true,
        inputEncoding: 'text',
      },
    ],
    [
      { type: 'tool-input-delta', id: 'c1', delta: '{"city":' },
      { type: 'tool-input-delta', toolCallId: 'c1', inputTextDelta: '{"city":' },
    ],
    [
      { type: 'tool-call', toolCallId: 'c1', toolName: 'weather', input: '{"city":"London"}' },
      { type: 'tool-input-available', toolCallId: 'c1', toolName: 'weather', input: { city: 'London' } },
    ],
    [
      { type: 'tool-call', toolCallId: 'c1', toolName: 'now', input: '' },
      { type: 'tool-input-available', toolCallId: 'c1', toolName: 'now', input: {} },
    ],
    [
      { type: 'tool-result', toolCallId: 'c1', toolName: 'search', result: { hits: 2 }, providerExecuted: true },
      { type: 'tool-output-available', toolCallId: 'c1', output: { hits: 2 }, providerExecuted: true },
    ],
    [
      { type: 'tool-result', toolCallId: 'c1', toolName: 'search', result: 'quota', isError: true },
      { type: 'tool-output-error', toolCallId: 'c1', errorText: 'quota' },
    ],
    [
      { type: 'tool-result', toolCallId: 'c1', toolName: 'search', result: { code: 429 }, isError: true },
      { type: 'tool-output-error', toolCallId: 'c1', errorText: '{"code":429}' },
    ],
    [{ type: 'stream-start', warnings: [] }, { type: 'start-step' }],
    [finishPart, { type: 'finish-step' }],
    [
      { type: 'error', error: { message: 'secret provider detail' } },
      { type: 'error', errorText: 'An error occurred.' },
    ],
  ])('maps %j to the chunk toUIMessageStream gives', (part, chunk) => {
    expect(chunkOf(part)).toStrictEqual(chunk);
  });

  it('reports a tool call whose input is not JSON as a dynamic tool-input-error', () => {
    expect(chunkOf({ type: 'tool-call', toolCallId: 'c1', toolName: 'weather', input: '{bad' })).toMatchObject({
      type: 'tool-input-error',
      toolCallId: 'c1',
      toolName: 'weather',
      input: '{bad',
      dynamic: true,
      errorText: expect.stringContaining('Invalid input for tool weather') as unknown,
    });
  });

  it('reads a tool call whose input is only whitespace as a call with no input, as the AI SDK does', () => {
    expect(chunkOf({ type: 'tool-call', toolCallId: 'c1', toolName: 'now', input: ' \n' })).toStrictEqual({
      type: 'tool-input-available',
      toolCallId: 'c1',
      toolName: 'now',
      input: {},
    });
  });

  it.each([
    { type: 'tool-input-end', id: 'c1' },
    { type: 'response-metadata', id: 'r1', modelId: 'm' },
    { type: 'raw', rawValue: {} },
    { type: 'ping' },
    { type: 'source', sourceType: 'url', id: 's', url: 'https://example.com' },
  ])('gives no chunk for %j, as the AI SDK gives none', (part) => {
    expect(chunkOf(part)).toBeUndefined();
  });

  it.each([{ type: 'file', mediaType: 'image/png', data: 'AAAA' }, { type: 'a-part-type-from-a-later-release' }])(
    'reports %j as having no chunk',
    (part) => {
      expect(() => chunkOf(part)).toThrowErrorInfo({
        code: ErrorCode.InvalidArgument,
        statusCode: 400,
        message: `unable to write event; no chunk for model stream part type '${part.type}'`,
      });
      expect(() => chunkOf(part)).toThrow(expect.objectContaining({ type: 'AblyRelayUnsupportedEvent' }));
    },
  );

  it.each([
    ['bytes that are not JSON', encoder.encode('{not json')],
    ['JSON that is not an object', bytesOf(['text-delta'])],
    ['a part with no type', bytesOf({ id: 't' })],
    ['a part lacking a field its chunk needs', bytesOf({ type: 'text-delta', id: 't' })],
    ['a custom part whose kind names no provider', bytesOf({ type: 'custom', kind: 'message_start' })],
    [
      'an error tool result with no result to report',
      bytesOf({ type: 'tool-result', toolCallId: 'c1', toolName: 'search', isError: true }),
    ],
  ])('throws a 400 InvalidArgument for %s', (_, bytes) => {
    expect(() => chunkOfModelStreamPart(bytes)).toThrowErrorInfo({ code: ErrorCode.InvalidArgument, statusCode: 400 });
    expect(() => chunkOfModelStreamPart(bytes)).toThrow(
      expect.not.objectContaining({ type: 'AblyRelayUnsupportedEvent' }),
    );
  });

  it.runIf(speaksV4)("gives the chunks the AI SDK's toUIMessageStream gives for the same model call", async () => {
    const parts = [
      { type: 'stream-start', warnings: [] },
      { type: 'custom', kind: 'anthropic.message_start', providerMetadata: { anthropic: { id: 'msg_1' } } },
      { type: 'response-metadata', id: 'r1', modelId: 'm' },
      { type: 'reasoning-start', id: 'r' },
      { type: 'reasoning-delta', id: 'r', delta: 'The user wants the weather.' },
      { type: 'reasoning-end', id: 'r', providerMetadata: { anthropic: { signature: 'sig' } } },
      { type: 'text-start', id: 't' },
      { type: 'text-delta', id: 't', delta: 'Checking ' },
      { type: 'text-delta', id: 't', delta: 'London.' },
      {
        type: 'text-end',
        id: 't',
        citations: [{ type: 'url', url: 'https://example.com', title: 'Example', citedText: 'London' }],
      },
      { type: 'tool-input-start', id: 'c1', toolName: 'weather', inputEncoding: 'json', title: 'Weather' },
      { type: 'tool-input-delta', id: 'c1', delta: '{"city":' },
      { type: 'tool-input-delta', id: 'c1', delta: '"London"}' },
      { type: 'tool-input-end', id: 'c1' },
      { type: 'tool-call', toolCallId: 'c1', toolName: 'weather', input: '{"city":"London"}' },
      { ...finishPart, finishReason: { unified: 'tool-calls', raw: 'tool_use' } },
    ];
    const tools = { weather: AI.tool({ inputSchema: AI.jsonSchema<{ city: string }>({ type: 'object' }) }) };

    const ours = parts.map((part) => chunkOf(part)).filter((chunk) => chunk !== undefined);

    expect(ours).toStrictEqual(await sdkChunksOf(parts, tools));
  });

  it("gives a model call's parts as chunks the AI SDK's reducer folds into the reply", async () => {
    const parts = [
      { type: 'stream-start', warnings: [] },
      { type: 'response-metadata', id: 'r1', modelId: 'm' },
      { type: 'reasoning-start', id: 'r' },
      { type: 'reasoning-delta', id: 'r', delta: 'The user said hi.' },
      { type: 'reasoning-end', id: 'r' },
      { type: 'text-start', id: 't' },
      { type: 'text-delta', id: 't', delta: 'Hello ' },
      { type: 'text-delta', id: 't', delta: 'there.' },
      { type: 'text-end', id: 't' },
      finishPart,
    ];
    // These parts give only chunk types every supported release has, which the reducer takes.
    const chunks = parts
      .map((part) => chunkOf(part))
      .filter((chunk): chunk is AI.UIMessageChunk => chunk !== undefined);

    const message = await foldWithProviderReducer([
      { type: 'start', messageId: 'msg_1' },
      ...chunks,
      { type: 'finish', finishReason: 'stop' },
    ]);

    expect(message?.parts.find((p): p is AI.TextUIPart => p.type === 'text')?.text).toBe('Hello there.');
    expect(message?.parts.find((p): p is AI.ReasoningUIPart => p.type === 'reasoning')?.text).toBe('The user said hi.');
  });
});
