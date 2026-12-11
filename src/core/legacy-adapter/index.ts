export type {
  AgentAdapter,
  AgentAdapterOptions,
  PipeOptions,
  SendOptions,
  SendResult,
  WriterOptions,
} from './agent-adapter.js';
export { createAgentAdapter } from './agent-adapter.js';
// eslint-disable-next-line @typescript-eslint/no-deprecated -- the Adaptor names stay exported as deprecated aliases of the Adapter names, so code that names them still compiles and runs
export { type AgentAdaptor, type AgentAdaptorOptions, createAgentAdaptor } from './agent-adapter.js';
// eslint-disable-next-line @typescript-eslint/no-deprecated -- Published stays exported as a deprecated alias of WrittenEvent, so code that names it still compiles
export type { EventWriter, EventWriterResult, Published, WriterHandoff, WrittenEvent } from './event-writer.js';
export type { MessageHeaders } from './headers.js';
export type { ChannelWriter } from './message-stream.js';
export type { PipeResult, PipeSource } from './pipe-stream.js';
export type {
  RelayAdapter,
  RelayAdapterFactory,
  RelayAdapterResult,
  RelayEvent,
  RelayJsonValue,
} from './relay-adapter.js';
export { createRelayAdapter } from './relay-adapter.js';
