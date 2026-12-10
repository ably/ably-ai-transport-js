export type {
  AgentAdapter,
  AgentAdapterOptions,
  FlushResult,
  PipeOptions,
  PipeResult,
  PipeSource,
  WriterHandoff,
} from './agent-adapter.js';
// eslint-disable-next-line @typescript-eslint/no-deprecated -- the Adaptor names stay exported as deprecated aliases of the Adapter names, so code that names them still compiles
export type { AgentAdaptor, AgentAdaptorOptions } from './agent-adapter.js';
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
