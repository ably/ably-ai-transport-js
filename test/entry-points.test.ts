/**
 * Guards what the public entry point publishes.
 *
 * Each entry point's `index.ts` is the authoritative list of its public API.
 * The module suites import internal files directly and never exercise the
 * barrel, so an export that goes missing would surface only in a consumer's
 * build.
 *
 * The type-level assertions are checked by `pnpm run typecheck` (which
 * includes `test/`): each names a public type on a local, so dropping a type
 * export fails the typecheck. The runtime assertions keep the cases live under
 * `pnpm test`.
 *
 * The codec assertion is an exact key set rather than a deny-list. A codec
 * exposes encode, decode, its id and its name and nothing else; anything more
 * means message assembly moved back inside the SDK, which is the boundary this
 * design exists to hold.
 *
 * These import the source barrel, not the package specifier, so they run
 * without a build. They therefore do not guard the `exports` map itself; that
 * is `pnpm run build`'s job, which fails if a declared subpath has no bundle.
 */

import type * as Ably from '@ably/pubsub-core';
import * as AGUIClient from '@ag-ui/client';
import type * as AGUI from '@ag-ui/core';
import type * as TanStack from '@tanstack/ai-client';
import { describe, expect, expectTypeOf, it } from 'vitest';

import type { AblyAgentOptions } from '../src/ag-ui/client/index.js';
import { AblyAgent } from '../src/ag-ui/client/index.js';
import { agUiAdapter, agUiAdaptor, agUiDecoder } from '../src/ag-ui/index.js';
import type { AblyConnectionOptions } from '../src/ag-ui/tanstack/index.js';
import { createAblyConnection } from '../src/ag-ui/tanstack/index.js';
import type { AnthropicEvent, AnthropicInput, AnthropicStreamEvent } from '../src/anthropic/index.js';
import { anthropicAdapter, anthropicAdaptor, anthropicDecoder } from '../src/anthropic/index.js';
import type {
  AgentAdapter,
  AgentAdapterOptions,
  AgentAdaptor,
  AgentAdaptorOptions,
  ChannelWriter,
  Codec,
  DecodedRow,
  Decoder,
  DecoderOptions,
  DefineCodecConfig,
  Delivery,
  EncodedMessage,
  EncodedRow,
  EventRow,
  EventRows,
  EventWriter,
  EventWriterResult,
  HeaderPrimitive,
  LogContext,
  Logger,
  LoggerOptions,
  LogHandler,
  MessageHeaders,
  PipeOptions,
  PipeResult,
  PipeSource,
  Published,
  RelayAdapter,
  RelayAdapterFactory,
  RelayAdapterResult,
  RelayEvent,
  RelayJsonValue,
  RowEvent,
  RowEventType,
  RowMessage,
  SendOptions,
  SendResult,
  Stripped,
  WriterHandoff,
  WriterOptions,
  WrittenEvent,
} from '../src/index.js';
import {
  consoleLogger,
  createAgentAdapter,
  createAgentAdaptor,
  createDecoder,
  createRelayAdapter,
  defineCodec,
  ErrorCode,
  errorInfoIs,
  EventEmitter,
  LogLevel,
  makeLogger,
  stripUndefined,
} from '../src/index.js';
import type { OpenAIEvent, OpenAIInput, OpenAIStreamEvent } from '../src/openai/index.js';
import { openaiAdapter, openaiAdaptor, openaiDecoder } from '../src/openai/index.js';
import type {
  AblyChatTransport,
  ChatTransportOptions,
  VercelCrossMajorChunk,
  VercelEvent,
  VercelUserMessage,
} from '../src/vercel/index.js';
import {
  createChatTransport,
  vercelAdapter,
  vercelAdaptor,
  vercelDecoder,
  vercelTemporalRelayAdapter,
} from '../src/vercel/index.js';
import { createMockChannel } from './helper/mock-channel.js';
import { createTestCodec, type TestEvent } from './helper/test-codec.js';

/** The only keys a built codec may carry. */
const CODEC_KEYS = ['decode', 'encode', 'id', 'name'];

describe('@ably/ai-transport', () => {
  it('exports the agent adapter factory', () => {
    expect(typeof createAgentAdapter).toBe('function');
    expectTypeOf<AgentAdapter<TestEvent>>().toHaveProperty('pipeEach');
    expectTypeOf<AgentAdapter<TestEvent>>().toHaveProperty('newWriter');
    expectTypeOf<AgentAdapter<TestEvent>>().toHaveProperty('adoptWriter');
    expectTypeOf<EventWriter<TestEvent>>().toHaveProperty('close');
    expectTypeOf<EventWriter<TestEvent>>().toHaveProperty('flush');
    expectTypeOf<EventWriterResult>().toHaveProperty('serial');
    expectTypeOf<EventWriterResult>().toHaveProperty('handoff');
    expectTypeOf<WriterHandoff>().toHaveProperty('streams');
    expectTypeOf<WriterOptions>().toHaveProperty('headers');
    expectTypeOf<AgentAdapterOptions>().toHaveProperty('headers');
    expectTypeOf<WrittenEvent<TestEvent>>().toHaveProperty('serial');
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- the test is that the deprecated name is still exported, as the same type
    expectTypeOf<Published<TestEvent>>().toEqualTypeOf<WrittenEvent<TestEvent>>();
  });

  it('exports the relay adapter factory and its types', () => {
    // eslint-disable-next-line unicorn/no-null -- the relay passes null when a route starts
    const adapter = createRelayAdapter(createTestCodec())(createMockChannel(), null);
    expect(typeof adapter.write).toBe('function');
    expect(typeof adapter.flush).toBe('function');
    expect(typeof adapter.close).toBe('function');
    expect(typeof adapter.abort).toBe('function');
    expectTypeOf(createRelayAdapter<TestEvent>).returns.toEqualTypeOf<RelayAdapterFactory<TestEvent>>();
    expectTypeOf<RelayAdapterFactory<TestEvent>>().returns.toEqualTypeOf<RelayAdapter<TestEvent>>();
    expectTypeOf<RelayEvent<TestEvent>>().toHaveProperty('data');
    expectTypeOf<RelayAdapterResult['handoff']>().toEqualTypeOf<RelayJsonValue | null>();
  });

  it('exports the codec builder and the decoder', () => {
    expect(typeof defineCodec).toBe('function');
    expect(typeof createDecoder).toBe('function');
  });

  it('builds a codec that carries encode, decode, its id and its name and nothing else', () => {
    const codec = createTestCodec();
    expect(Object.keys(codec).toSorted()).toEqual(CODEC_KEYS);
  });

  it('exports the utilities, emitter, errors and logger', () => {
    expect(typeof stripUndefined).toBe('function');
    expect(typeof EventEmitter).toBe('function');
    expect(typeof ErrorCode.InvalidArgument).toBe('number');
    expect(typeof errorInfoIs).toBe('function');
    expect(typeof makeLogger).toBe('function');
    expect(typeof consoleLogger).toBe('function');
    expect(LogLevel.Silent).toBeDefined();
  });

  it('exports the public types', () => {
    expectTypeOf<SendResult>().toHaveProperty('serial');
    expectTypeOf<SendOptions>().toHaveProperty('headers');
    expectTypeOf<MessageHeaders>().not.toBeNever();
    expectTypeOf<PipeOptions>().toHaveProperty('signal');
    expectTypeOf<PipeResult>().toHaveProperty('lastPublishSerial');
    expectTypeOf<PipeSource<TestEvent>>().not.toBeNever();
    expectTypeOf<ChannelWriter>().toHaveProperty('appendMessage');
    expectTypeOf<Codec<TestEvent>>().toHaveProperty('decode');
    expectTypeOf<Codec<TestEvent>['encode']>().returns.toEqualTypeOf<EncodedMessage[]>();
    expectTypeOf<Codec<TestEvent>['decode']>().returns.toEqualTypeOf<TestEvent[]>();
    expectTypeOf<EncodedMessage>().toHaveProperty('message');
    expectTypeOf<Delivery<TestEvent>>().toHaveProperty('message');
    expectTypeOf<Decoder<TestEvent>>().toHaveProperty('receive');
    expectTypeOf<Decoder<TestEvent>['decode']>().returns.toEqualTypeOf<Delivery<TestEvent>[]>();
    expectTypeOf<DecoderOptions>().toHaveProperty('logger');
    expectTypeOf<DefineCodecConfig<TestEvent, TestEvent['type']>>().toHaveProperty('events');
    expectTypeOf<EventRows<TestEvent, TestEvent['type']>>().toHaveProperty('note');
    expectTypeOf<EventRow<TestEvent, 'note'>>().toHaveProperty('encode');
    expectTypeOf<RowEvent<TestEvent, 'note'>>().toEqualTypeOf<{ type: 'note'; text: string }>();
    expectTypeOf<RowEventType<'data-*'>>().toEqualTypeOf<`data-${string}`>();
    expectTypeOf<RowMessage>().toHaveProperty('fields');
    expectTypeOf<RowMessage>().toHaveProperty('headers');
    expectTypeOf<HeaderPrimitive>().toEqualTypeOf<string | number | boolean | null>();
    expectTypeOf<EncodedRow>().toHaveProperty('publish');
    expectTypeOf<DecodedRow>().toHaveProperty('type');
    expectTypeOf<Stripped<{ a: string | undefined }>>().not.toBeNever();
    expectTypeOf<Logger>().toHaveProperty('withContext');
    expectTypeOf<LoggerOptions>().toHaveProperty('logLevel');
    expectTypeOf<LogHandler>().toBeFunction();
    expectTypeOf<LogContext>().not.toBeNever();
    expectTypeOf<Ably.ErrorInfo>().toHaveProperty('code');
  });
});

describe('@ably/ai-transport/vercel', () => {
  it('exports an agent adapter factory', () => {
    const adapter = vercelAdapter(createMockChannel());
    expect(typeof adapter.send).toBe('function');
    expect(typeof adapter.pipe).toBe('function');
    expect(typeof adapter.pipeEach).toBe('function');
    expect(typeof adapter.newWriter).toBe('function');
    expect(typeof adapter.adoptWriter).toBe('function');
  });

  it("exports the relay adapter factory for Temporal's AI SDK plugin", () => {
    expectTypeOf(vercelTemporalRelayAdapter).returns.toEqualTypeOf<RelayAdapterFactory<VercelEvent | Uint8Array>>();
    // eslint-disable-next-line unicorn/no-null -- the relay passes null when a route starts
    expect(typeof vercelTemporalRelayAdapter()(createMockChannel(), null).write).toBe('function');
  });

  it('exports a decoder factory', () => {
    expect(typeof vercelDecoder().receive).toBe('function');
    expect(typeof vercelDecoder().decode).toBe('function');
  });

  it('exports its event types', () => {
    expectTypeOf<VercelEvent>().toHaveProperty('type');
    expectTypeOf<VercelUserMessage>().toHaveProperty('message');
    expectTypeOf<VercelCrossMajorChunk>().toHaveProperty('type');
  });

  it('exports the useChat transport factory and its types', () => {
    expect(typeof createChatTransport).toBe('function');
    expectTypeOf(createChatTransport).returns.toEqualTypeOf<AblyChatTransport>();
    expectTypeOf<AblyChatTransport>().toHaveProperty('sendMessages');
    expectTypeOf<AblyChatTransport>().toHaveProperty('reconnectToStream');
    expectTypeOf<AblyChatTransport>().toHaveProperty('close');
    expectTypeOf<AblyChatTransport['resumeStreamIsReplay']>().toEqualTypeOf<true>();
    expectTypeOf<ChatTransportOptions>().toHaveProperty('channel');
  });
});

describe('@ably/ai-transport/openai', () => {
  it('exports an agent adapter factory', () => {
    const adapter = openaiAdapter(createMockChannel());
    expect(typeof adapter.send).toBe('function');
    expect(typeof adapter.pipe).toBe('function');
    expect(typeof adapter.pipeEach).toBe('function');
    expect(typeof adapter.newWriter).toBe('function');
    expect(typeof adapter.adoptWriter).toBe('function');
  });

  it('exports a decoder factory', () => {
    expect(typeof openaiDecoder().receive).toBe('function');
    expect(typeof openaiDecoder().decode).toBe('function');
  });

  it('exports its event types', () => {
    expectTypeOf<OpenAIEvent>().toHaveProperty('type');
    expectTypeOf<OpenAIInput>().toHaveProperty('items');
    expectTypeOf<OpenAIStreamEvent>().toHaveProperty('type');
  });
});

describe('@ably/ai-transport/ag-ui', () => {
  it('exports an agent adapter factory', () => {
    const adapter = agUiAdapter(createMockChannel());
    expect(typeof adapter.send).toBe('function');
    expect(typeof adapter.pipe).toBe('function');
    expect(typeof adapter.pipeEach).toBe('function');
    expect(typeof adapter.newWriter).toBe('function');
    expect(typeof adapter.adoptWriter).toBe('function');
  });

  it('exports a decoder factory', () => {
    expect(typeof agUiDecoder().receive).toBe('function');
    expect(typeof agUiDecoder().decode).toBe('function');
  });

  it('carries AG-UI’s event union', () => {
    expectTypeOf(agUiAdapter(createMockChannel())).toEqualTypeOf<AgentAdapter<AGUI.Event>>();
    expectTypeOf(agUiDecoder()).toEqualTypeOf<Decoder<AGUI.Event>>();
  });
});

describe('@ably/ai-transport/ag-ui/client', () => {
  it('exports the AG-UI agent, a class that extends HttpAgent, and its options type', () => {
    expect(AblyAgent.prototype).toBeInstanceOf(AGUIClient.HttpAgent);
    expectTypeOf(AblyAgent).constructorParameters.toEqualTypeOf<[options: AblyAgentOptions]>();
    expectTypeOf(AblyAgent).instance.toExtend<AGUIClient.HttpAgent>();
    expectTypeOf<AblyAgentOptions>().toHaveProperty('channel');
    expectTypeOf<AblyAgentOptions>().toHaveProperty('url');
    expectTypeOf<AblyAgentOptions>().toHaveProperty('logger');
  });
});

describe('@ably/ai-transport/tanstack', () => {
  it("exports the TanStack AI connection factory, which returns TanStack AI's connection, and its options type", () => {
    expect(typeof createAblyConnection).toBe('function');
    expectTypeOf(createAblyConnection).parameters.toEqualTypeOf<[options: AblyConnectionOptions]>();
    expectTypeOf(createAblyConnection).returns.toEqualTypeOf<TanStack.SubscribeConnectionAdapter>();
    expectTypeOf<AblyConnectionOptions>().toHaveProperty('channel');
    expectTypeOf<AblyConnectionOptions['connection']>().toEqualTypeOf<TanStack.ConnectConnectionAdapter>();
    expectTypeOf<AblyConnectionOptions['joinRun']>().toEqualTypeOf<TanStack.SubscribeConnectionAdapter['joinRun']>();
    expectTypeOf<AblyConnectionOptions>().toHaveProperty('logger');
  });
});

describe('@ably/ai-transport/anthropic', () => {
  it('exports an agent adapter factory', () => {
    const adapter = anthropicAdapter(createMockChannel());
    expect(typeof adapter.send).toBe('function');
    expect(typeof adapter.pipe).toBe('function');
    expect(typeof adapter.pipeEach).toBe('function');
    expect(typeof adapter.newWriter).toBe('function');
    expect(typeof adapter.adoptWriter).toBe('function');
  });

  it('exports a decoder factory', () => {
    expect(typeof anthropicDecoder().receive).toBe('function');
    expect(typeof anthropicDecoder().decode).toBe('function');
  });

  it('exports its event types', () => {
    expectTypeOf<AnthropicEvent>().toHaveProperty('type');
    expectTypeOf<AnthropicInput>().toHaveProperty('messages');
    expectTypeOf<AnthropicStreamEvent>().toHaveProperty('type');
  });
});

/* eslint-disable @typescript-eslint/no-deprecated -- these cases check that the deprecated Adaptor names are still exported */
describe('the deprecated Adaptor names', () => {
  it('are the same values as the Adapter names', () => {
    expect(createAgentAdaptor).toBe(createAgentAdapter);
    expect(vercelAdaptor).toBe(vercelAdapter);
    expect(openaiAdaptor).toBe(openaiAdapter);
    expect(agUiAdaptor).toBe(agUiAdapter);
    expect(anthropicAdaptor).toBe(anthropicAdapter);
  });

  it('have the same types as the Adapter names', () => {
    expectTypeOf(createAgentAdaptor).toEqualTypeOf(createAgentAdapter);
    expectTypeOf(vercelAdaptor).toEqualTypeOf(vercelAdapter);
    expectTypeOf(openaiAdaptor).toEqualTypeOf(openaiAdapter);
    expectTypeOf(agUiAdaptor).toEqualTypeOf(agUiAdapter);
    expectTypeOf(anthropicAdaptor).toEqualTypeOf(anthropicAdapter);
    expectTypeOf<AgentAdaptor<TestEvent>>().toEqualTypeOf<AgentAdapter<TestEvent>>();
    expectTypeOf<AgentAdaptorOptions>().toEqualTypeOf<AgentAdapterOptions>();
  });

  it('create an adapter that publishes', async () => {
    const channel = createMockChannel();
    const options: AgentAdaptorOptions = { headers: { source: 'test' } };
    const adapter: AgentAdaptor<TestEvent> = createAgentAdaptor(channel, createTestCodec(), options);
    await adapter.send({ type: 'note', text: 'hello' });
    expect(channel.publishCalls).toHaveLength(1);
  });
});
/* eslint-enable @typescript-eslint/no-deprecated */
