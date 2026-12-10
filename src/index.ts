// The agent adapter's contract. Each provider entry point has the factory for its own.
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
} from './core/adapter/index.js';
// eslint-disable-next-line @typescript-eslint/no-deprecated -- the Adaptor names and Published stay exported as deprecated aliases, so code that names them still compiles
export type { AgentAdaptor, AgentAdaptorOptions, Published } from './core/adapter/index.js';

// Errors
export { ErrorCode, errorInfoIs } from './errors.js';

// Logger
export type { LogContext, Logger, LoggerOptions, LogHandler } from './logger.js';
export { consoleLogger, LogLevel, makeLogger } from './logger.js';
