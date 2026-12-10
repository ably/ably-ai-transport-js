// The agent adapter's contract, and the factories for an application's own
// event format. Each provider entry point has the factory for its own.
export type {
  AgentAdapter,
  AgentAdapterOptions,
  ChannelWriter,
  EventFormat,
  EventWriter,
  EventWriterResult,
  EventWrites,
  HeaderPrimitive,
  MessageHeaders,
  PipeOptions,
  PipeResult,
  PipeSource,
  PublishOptions,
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

// The decoder
export type { Delivery } from './core/codec/index.js';
export type { Decoder, DecoderOptions } from './core/decoder/index.js';

// Errors
export { ErrorCode, errorInfoIs } from './errors.js';

// Logger
export type { LogContext, Logger, LoggerOptions, LogHandler } from './logger.js';
export { consoleLogger, LogLevel, makeLogger } from './logger.js';
