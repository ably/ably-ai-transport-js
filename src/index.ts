// The agent adapter
export type {
  AgentAdapter,
  AgentAdapterOptions,
  ChannelWriter,
  EventWriter,
  EventWriterResult,
  MessageHeaders,
  PipeOptions,
  PipeResult,
  PipeSource,
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- Published stays exported as a deprecated alias of WrittenEvent, so code that names it still compiles
  Published,
  RelayAdapter,
  RelayAdapterFactory,
  RelayAdapterResult,
  RelayEvent,
  RelayJsonValue,
  SendOptions,
  SendResult,
  WriterHandoff,
  WriterOptions,
  WrittenEvent,
} from './core/legacy-adapter/index.js';
export { createAgentAdapter, createRelayAdapter } from './core/legacy-adapter/index.js';
// eslint-disable-next-line @typescript-eslint/no-deprecated -- the Adaptor names stay exported as deprecated aliases of the Adapter names, so code that names them still compiles and runs
export { type AgentAdaptor, type AgentAdaptorOptions, createAgentAdaptor } from './core/legacy-adapter/index.js';

// Codec contract and builder
export type {
  Codec,
  DecodedRow,
  DefineCodecConfig,
  Delivery,
  EncodedMessage,
  EncodedRow,
  EventRow,
  EventRows,
  HeaderPrimitive,
  RowEvent,
  RowEventType,
  RowMessage,
} from './core/codec/index.js';
export { defineCodec } from './core/codec/index.js';

// The decoder
export type { Decoder, DecoderOptions } from './core/decoder/index.js';
export { createDecoder } from './core/decoder/index.js';

// Utilities
export type { Stripped } from './utils.js';
export { stripUndefined } from './utils.js';

// Event emitter
export { EventEmitter } from './event-emitter.js';

// Errors
export { ErrorCode, errorInfoIs } from './errors.js';

// Logger
export type { LogContext, Logger, LoggerOptions, LogHandler } from './logger.js';
export { consoleLogger, LogLevel, makeLogger } from './logger.js';
