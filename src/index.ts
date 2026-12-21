// An event format: what an adapter and a reader are both built on, and what
// its `write` and its `read` are each given.
export type {
  EventFormat,
  MessageDelivery,
  MessageWriter,
  PublishOptions,
  ReadEvent,
  WriteEvent,
} from './core/format.js';
// The agent adapter's contract, and the factories for an application's own
// event format. Each provider entry point has the factory for its own.
export type {
  AgentAdapter,
  AgentAdapterOptions,
  ChannelWriter,
  EventWriter,
  EventWriterResult,
  HeaderPrimitive,
  MessageHeaders,
  PipeOptions,
  PipeResult,
  PipeSource,
  RelayAdapter,
  RelayAdapterFactory,
  RelayAdapterOptions,
  RelayAdapterResult,
  RelayEvent,
  RelayJsonValue,
  SendOptions,
  SendResult,
  WriterHandoff,
  WriterOptions,
  WrittenEvent,
} from './core/agent/index.js';
export { createAgentAdapter, createRelayAdapter } from './core/agent/index.js';
// eslint-disable-next-line @typescript-eslint/no-deprecated -- the Adaptor names and Published stay exported as deprecated aliases, so code that names them still compiles
export type { AgentAdaptor, AgentAdaptorOptions, Published } from './core/agent/index.js';
// eslint-disable-next-line @typescript-eslint/no-deprecated -- createAgentAdaptor stays exported as a deprecated alias of createAgentAdapter, so code that names it still compiles
export { createAgentAdaptor } from './core/agent/index.js';

// The reader of what an agent adapter wrote, for an application that reads
// the channel itself.
export type { EventDelivery, EventReader, EventReaderOptions, ReadableFormat } from './core/client/index.js';
export { createEventReader } from './core/client/index.js';

// Errors
export { ErrorCode, errorInfoIs } from './errors.js';

// Logger
export type { LogContext, Logger, LoggerOptions, LogHandler } from './logger.js';
export { consoleLogger, LogLevel, makeLogger } from './logger.js';
