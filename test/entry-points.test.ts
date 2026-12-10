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
 * Each entry point's values are asserted as an exact key set rather than a
 * deny-list. No entry point exports a value that reads the channel: an
 * application reads each message's `data` and applies patches with its
 * Pub/Sub client, so a decoder or a projection exported here would mean
 * message assembly moved back inside the SDK, which is the boundary this
 * design exists to hold.
 *
 * These import the source barrel, not the package specifier, so they run
 * without a build. They therefore do not guard the `exports` map itself; that
 * is `pnpm run build`'s job, which fails if a declared subpath has no bundle.
 */

import type * as Ably from '@ably/pubsub-core';
import * as AGUIClient from '@ag-ui/client';
import type * as AGUI from '@ag-ui/core';
import { EventType } from '@ag-ui/core';
import { describe, expect, expectTypeOf, it } from 'vitest';

import * as AgUiClientCdn from '../src/ag-ui/client/cdn.js';
import type { AblyAgentOptions } from '../src/ag-ui/client/index.js';
import { AblyAgent } from '../src/ag-ui/client/index.js';
import * as AgUi from '../src/ag-ui/index.js';
import { agUiAdapter, agUiAdaptor, agUiFormat } from '../src/ag-ui/index.js';
import type {
  AnthropicErrorEvent,
  AnthropicEvent,
  AnthropicInput,
  AnthropicStreamEvent,
} from '../src/anthropic/index.js';
import * as Anthropic from '../src/anthropic/index.js';
import { anthropicAdapter, anthropicAdaptor, anthropicFormat } from '../src/anthropic/index.js';
import type {
  AgentAdapter,
  AgentAdapterOptions,
  AgentAdaptor,
  AgentAdaptorOptions,
  ChannelWriter,
  EventDelivery,
  EventFormat,
  EventReader,
  EventReaderOptions,
  EventWriter,
  EventWriterResult,
  HeaderPrimitive,
  LogContext,
  Logger,
  LoggerOptions,
  LogHandler,
  MessageDelivery,
  MessageHeaders,
  MessageWriter,
  PipeOptions,
  PipeResult,
  PipeSource,
  PublishOptions,
  ReadableFormat,
  ReadEvent,
  RelayAdapter,
  RelayAdapterFactory,
  RelayAdapterOptions,
  RelayAdapterResult,
  RelayEvent,
  RelayJsonValue,
  SendOptions,
  SendResult,
  WriteEvent,
  WriterHandoff,
  WriterOptions,
  WrittenEvent,
} from '../src/index.js';
import * as Root from '../src/index.js';
import {
  consoleLogger,
  createAgentAdapter,
  createAgentAdaptor,
  createEventReader,
  createRelayAdapter,
  ErrorCode,
  errorInfoIs,
  LogLevel,
  makeLogger,
} from '../src/index.js';
import type { OpenAIEvent, OpenAIInput, OpenAIStreamEvent } from '../src/openai/index.js';
import * as OpenAI from '../src/openai/index.js';
import { openaiAdapter, openaiAdaptor, openaiFormat } from '../src/openai/index.js';
import * as VercelCdn from '../src/vercel/client/cdn.js';
import type {
  AblyChatTransport,
  ChatTransportOptions,
  VercelCrossMajorChunk,
  VercelEvent,
  VercelUserMessage,
} from '../src/vercel/index.js';
import * as Vercel from '../src/vercel/index.js';
import {
  createChatTransport,
  VERCEL_MESSAGE_NAME,
  vercelAdapter,
  vercelAdaptor,
  vercelFormat,
  vercelTemporalRelayAdapter,
} from '../src/vercel/index.js';
import { createMockChannel } from './helper/mock-channel.js';
import { type TestEvent, testFormat } from './helper/test-events.js';

describe('@ably/ai-transport', () => {
  it('exports the agent adapter’s contract', () => {
    expectTypeOf<AgentAdapter<TestEvent>['send']>().toEqualTypeOf<
      (event: TestEvent, options?: SendOptions) => Promise<SendResult>
    >();
    expectTypeOf<AgentAdapter<TestEvent>>().toHaveProperty('pipe');
    expectTypeOf<AgentAdapter<TestEvent>['pipeEach']>().returns.toEqualTypeOf<AsyncIterable<WrittenEvent<TestEvent>>>();
    expectTypeOf<AgentAdapter<TestEvent>['newWriter']>().toEqualTypeOf<
      (options?: WriterOptions) => EventWriter<TestEvent>
    >();
    expectTypeOf<AgentAdapter<TestEvent>['adoptWriter']>().toEqualTypeOf<
      (handoff: WriterHandoff, options?: WriterOptions) => EventWriter<TestEvent>
    >();
    expectTypeOf<EventWriter<TestEvent>['write']>().toEqualTypeOf<(event: TestEvent) => void>();
    expectTypeOf<EventWriter<TestEvent>>().toHaveProperty('flush');
    expectTypeOf<EventWriter<TestEvent>>().toHaveProperty('close');
    expectTypeOf<EventWriter<TestEvent>>().toHaveProperty('abort');
    expectTypeOf<EventWriter<TestEvent>>().toExtend<AsyncDisposable>();
    expectTypeOf<EventWriterResult>().toHaveProperty('serial');
    expectTypeOf<EventWriterResult>().toHaveProperty('handoff');
    expectTypeOf<WriterHandoff>().toHaveProperty('streams');
    expectTypeOf<AgentAdapterOptions>().toHaveProperty('headers');
  });

  it('exports the relay adapter’s contract', () => {
    expectTypeOf<RelayAdapterFactory<TestEvent>>().returns.toEqualTypeOf<RelayAdapter<TestEvent>>();
    expectTypeOf<RelayAdapterFactory<TestEvent>>().parameters.toEqualTypeOf<
      [channel: ChannelWriter, handoff: RelayJsonValue | null]
    >();
    expectTypeOf<RelayAdapter<TestEvent>['write']>().toEqualTypeOf<(event: RelayEvent<TestEvent>) => void>();
    expectTypeOf<RelayAdapter<TestEvent>['flush']>().returns.resolves.toEqualTypeOf<RelayAdapterResult>();
    expectTypeOf<RelayAdapter<TestEvent>['close']>().returns.resolves.toEqualTypeOf<RelayAdapterResult>();
    expectTypeOf<RelayAdapter<TestEvent>['abort']>().toEqualTypeOf<() => void>();
    expectTypeOf<RelayEvent<TestEvent>>().toHaveProperty('data');
    expectTypeOf<RelayAdapterResult['handoff']>().toEqualTypeOf<RelayJsonValue | null>();
    expectTypeOf<RelayAdapterOptions>().toEqualTypeOf<Omit<AgentAdapterOptions, 'handoff'>>();
  });

  it('exports the agent adapter factory', () => {
    const adapter = createAgentAdapter(createMockChannel(), testFormat);
    expect(typeof adapter.send).toBe('function');
    expect(typeof adapter.pipe).toBe('function');
    expect(typeof adapter.pipeEach).toBe('function');
    expect(typeof adapter.newWriter).toBe('function');
    expect(typeof adapter.adoptWriter).toBe('function');
    expectTypeOf<EventFormat<TestEvent>['write']>().toEqualTypeOf<WriteEvent<TestEvent>>();
    expectTypeOf<WriteEvent<TestEvent>>().parameter(0).toEqualTypeOf<MessageWriter>();
    expectTypeOf<EventFormat<TestEvent>['read']>().toEqualTypeOf<ReadEvent<TestEvent> | undefined>();
    expectTypeOf<ReadEvent<TestEvent>>().parameter(0).toEqualTypeOf<MessageDelivery>();
    expectTypeOf<MessageDelivery['operations']>().toEqualTypeOf<Ably.MessagePatchDataOperation[]>();
    expectTypeOf<MessageWriter['patch']>().parameter(2).toEqualTypeOf<Ably.MessagePatchDataOperation[]>();
    expectTypeOf<PublishOptions>().toHaveProperty('starts');
  });

  it('exports the relay adapter factory and its types', () => {
    expectTypeOf(createRelayAdapter<TestEvent>).returns.toEqualTypeOf<RelayAdapterFactory<TestEvent>>();
    // eslint-disable-next-line unicorn/no-null -- the relay passes null when a route starts
    const adapter = createRelayAdapter(testFormat)(createMockChannel(), null);
    expect(Object.keys(adapter).toSorted()).toEqual(['abort', 'close', 'flush', 'write']);
  });

  it('exports the event reader and its types', () => {
    expectTypeOf(createEventReader<TestEvent>).returns.toEqualTypeOf<EventReader<TestEvent>>();
    expectTypeOf(createEventReader<TestEvent>)
      .parameter(0)
      .toEqualTypeOf<ReadableFormat<TestEvent>>();
    expectTypeOf(createEventReader<TestEvent>)
      .parameter(1)
      .toEqualTypeOf<EventReaderOptions | undefined>();
    expectTypeOf<EventReader<TestEvent>['read']>().returns.toEqualTypeOf<EventDelivery<TestEvent> | undefined>();
    expect(typeof createEventReader(testFormat).read).toBe('function');
  });

  it('exports the factories for an application’s own format, the event reader, the errors and the logger as its only values', () => {
    expect(Object.keys(Root).toSorted()).toEqual([
      'ErrorCode',
      'LogLevel',
      'consoleLogger',
      'createAgentAdapter',
      'createAgentAdaptor',
      'createEventReader',
      'createRelayAdapter',
      'errorInfoIs',
      'makeLogger',
    ]);
  });

  it('exports the errors and logger', () => {
    expect(typeof ErrorCode.InvalidArgument).toBe('number');
    expect(typeof errorInfoIs).toBe('function');
    expect(typeof makeLogger).toBe('function');
    expect(typeof consoleLogger).toBe('function');
    expect(LogLevel.Silent).toBeDefined();
  });

  it('exports the public types', () => {
    expectTypeOf<MessageHeaders>().not.toBeNever();
    expectTypeOf<PipeOptions>().toHaveProperty('signal');
    expectTypeOf<PipeOptions>().toHaveProperty('headers');
    expectTypeOf<SendOptions>().toHaveProperty('headers');
    expectTypeOf<WriterOptions>().toHaveProperty('headers');
    expectTypeOf<PipeResult>().toHaveProperty('lastPublishSerial');
    expectTypeOf<PipeSource<TestEvent>>().not.toBeNever();
    expectTypeOf<ChannelWriter>().toHaveProperty('publish');
    expectTypeOf<ChannelWriter>().toHaveProperty('newMessageStream');
    expectTypeOf<ChannelWriter>().toHaveProperty('adoptMessageStream');
    expectTypeOf<HeaderPrimitive>().toEqualTypeOf<string | number | boolean | null>();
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
    expectTypeOf(vercelTemporalRelayAdapter).parameter(0).toEqualTypeOf<RelayAdapterOptions | undefined>();
    // eslint-disable-next-line unicorn/no-null -- the relay passes null when a route starts
    const adapter = vercelTemporalRelayAdapter()(createMockChannel(), null);
    expect(Object.keys(adapter).toSorted()).toEqual(['abort', 'close', 'flush', 'write']);
  });

  it('exports its message name, its format, an agent adapter factory, the Temporal relay adapter factory and the useChat transport', () => {
    expect(Object.keys(Vercel).toSorted()).toEqual([
      'VERCEL_MESSAGE_NAME',
      'createChatTransport',
      'vercelAdapter',
      'vercelAdaptor',
      'vercelFormat',
      'vercelTemporalRelayAdapter',
    ]);
  });

  it('exports a format an event reader and an agent adapter take, for the application’s UIMessage type parameters', () => {
    type Typed = VercelEvent<{ model: string }, { weather: { city: string } }>;
    expectTypeOf(createEventReader(vercelFormat)).toEqualTypeOf<EventReader<VercelEvent>>();
    expectTypeOf(createEventReader<Typed>(vercelFormat)).toEqualTypeOf<EventReader<Typed>>();
    expectTypeOf(createAgentAdapter<Typed>(createMockChannel(), vercelFormat)).toEqualTypeOf<AgentAdapter<Typed>>();
    expect(vercelFormat.name).toBe(VERCEL_MESSAGE_NAME);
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

  it('exports its message name, its format and an agent adapter factory', () => {
    expect(Object.keys(OpenAI).toSorted()).toEqual([
      'OPENAI_MESSAGE_NAME',
      'openaiAdapter',
      'openaiAdaptor',
      'openaiFormat',
    ]);
    expectTypeOf(createEventReader(openaiFormat)).toEqualTypeOf<EventReader<OpenAIEvent>>();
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

  it('exports its message name, its format and an agent adapter factory', () => {
    expect(Object.keys(AgUi).toSorted()).toEqual(['AG_UI_MESSAGE_NAME', 'agUiAdapter', 'agUiAdaptor', 'agUiFormat']);
    expectTypeOf(createEventReader(agUiFormat)).toEqualTypeOf<EventReader<AGUI.Event>>();
  });

  it('carries AG-UI’s event union', () => {
    expectTypeOf(agUiAdapter(createMockChannel())).toEqualTypeOf<AgentAdapter<AGUI.Event>>();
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

describe('@ably/ai-transport/anthropic', () => {
  it('exports an agent adapter factory', () => {
    const adapter = anthropicAdapter(createMockChannel());
    expect(typeof adapter.send).toBe('function');
    expect(typeof adapter.pipe).toBe('function');
    expect(typeof adapter.pipeEach).toBe('function');
    expect(typeof adapter.newWriter).toBe('function');
    expect(typeof adapter.adoptWriter).toBe('function');
  });

  it('exports its message name, its format and an agent adapter factory', () => {
    expectTypeOf(createEventReader(anthropicFormat)).toEqualTypeOf<EventReader<AnthropicEvent>>();
    expect(Object.keys(Anthropic).toSorted()).toEqual([
      'ANTHROPIC_MESSAGE_NAME',
      'anthropicAdapter',
      'anthropicAdaptor',
      'anthropicFormat',
    ]);
  });

  it('exports its event types', () => {
    expectTypeOf<AnthropicEvent>().toHaveProperty('type');
    expectTypeOf<AnthropicInput>().toHaveProperty('messages');
    expectTypeOf<AnthropicStreamEvent>().toHaveProperty('type');
    expectTypeOf<AnthropicErrorEvent>().toHaveProperty('error');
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
    const adapter: AgentAdaptor<AGUI.Event> = agUiAdaptor(channel, options);
    await adapter.send({ type: EventType.CUSTOM, name: 'note', value: 'hello' });
    expect(channel.publishCalls).toHaveLength(1);
  });
});
/* eslint-enable @typescript-eslint/no-deprecated */

describe('the AG-UI client CDN bundle', () => {
  it('exports the AG-UI agent, the errors and the logger', () => {
    expect(Object.keys(AgUiClientCdn).toSorted()).toEqual([
      'AblyAgent',
      'ErrorCode',
      'LogLevel',
      'consoleLogger',
      'errorInfoIs',
      'makeLogger',
    ]);
    expect(AgUiClientCdn.AblyAgent).toBe(AblyAgent);
  });
});

describe('the Vercel CDN bundle', () => {
  it('exports the useChat transport, the errors and the logger, and no agent adapter', () => {
    expect(Object.keys(VercelCdn).toSorted()).toEqual([
      'ErrorCode',
      'LogLevel',
      'consoleLogger',
      'createChatTransport',
      'errorInfoIs',
      'makeLogger',
    ]);
    expect(VercelCdn.createChatTransport).toBe(Vercel.createChatTransport);
  });
});
