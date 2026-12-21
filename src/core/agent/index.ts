export type {
  AgentAdapter,
  AgentAdapterOptions,
  EventWriter,
  EventWriterResult,
  PipeOptions,
  PipeResult,
  PipeSource,
  SendOptions,
  SendResult,
  WriterHandoff,
  WriterOptions,
  WrittenEvent,
} from './adapter.js';
// eslint-disable-next-line @typescript-eslint/no-deprecated -- Published stays exported as a deprecated alias of WrittenEvent, so code that names it still compiles
export type { Published } from './adapter.js';
export { createAgentAdapter } from './adapter.js';
export type { ChannelWriter } from './channel-writer.js';
export type { HeaderPrimitive, MessageHeaders } from './headers.js';
export type {
  RelayAdapter,
  RelayAdapterFactory,
  RelayAdapterOptions,
  RelayAdapterResult,
  RelayEvent,
  RelayJsonValue,
} from './relay-adapter.js';
export { createRelayAdapter } from './relay-adapter.js';
