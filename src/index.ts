// The agent adapter's contract. Each provider entry point has the factory for its own.
export type {
  AgentAdapter,
  AgentAdapterOptions,
  ChannelWriter,
  FlushResult,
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
  WriterHandoff,
} from './core/agent/index.js';
// eslint-disable-next-line @typescript-eslint/no-deprecated -- the Adaptor names stay exported as deprecated aliases of the Adapter names, so code that names them still compiles
export type { AgentAdaptor, AgentAdaptorOptions } from './core/agent/index.js';

// The decoder
export type { Delivery } from './core/codec/index.js';
export type { Decoder, DecoderOptions } from './core/decoder/index.js';

// Errors
export { ErrorCode, errorInfoIs } from './errors.js';

// Logger
export type { LogContext, Logger, LoggerOptions, LogHandler } from './logger.js';
export { consoleLogger, LogLevel, makeLogger } from './logger.js';
