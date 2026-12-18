// The agent adapter's contract, and the factories for an application's own
// event format. Each provider entry point has the factory for its own.
export type {
  AgentAdapter,
  AgentAdapterOptions,
  ChannelWriter,
  EventFormat,
  EventWriter,
  EventWriterResult,
  HeaderPrimitive,
  MessageDelivery,
  MessageHeaders,
  MessageWriter,
  PipeOptions,
  PipeResult,
  PipeSource,
  PublishOptions,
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
} from './core/adapter/index.js';
export { createAgentAdapter, createRelayAdapter } from './core/adapter/index.js';
// eslint-disable-next-line @typescript-eslint/no-deprecated -- the Adaptor names and Published stay exported as deprecated aliases, so code that names them still compiles
export type { AgentAdaptor, AgentAdaptorOptions, Published } from './core/adapter/index.js';
// eslint-disable-next-line @typescript-eslint/no-deprecated -- createAgentAdaptor stays exported as a deprecated alias of createAgentAdapter, so code that names it still compiles
export { createAgentAdaptor } from './core/adapter/index.js';

// The reader of what an agent adapter wrote, for an application that reads
// the channel itself.
export type { EventDelivery, EventReader, EventReaderOptions, ReadableFormat } from './core/client/event-reader.js';
export { createEventReader } from './core/client/event-reader.js';

// Errors
export { ErrorCode, errorInfoIs } from './errors.js';

// Logger
export type { LogContext, Logger, LoggerOptions, LogHandler } from './logger.js';
export { consoleLogger, LogLevel, makeLogger } from './logger.js';
