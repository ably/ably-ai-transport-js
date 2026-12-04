// The Vercel AI SDK: an agent adapter and a decoder over its codec
export { vercelAdapter } from './adapter.js';
// eslint-disable-next-line @typescript-eslint/no-deprecated -- vercelAdaptor stays exported as a deprecated alias of vercelAdapter, so code that names it still runs
export { vercelAdaptor } from './adapter.js';
export type { VercelCrossMajorChunk, VercelEvent, VercelUserMessage } from './codec/events.js';
export { vercelDecoder } from './decoder.js';

// The relay adapter for Temporal's AI SDK plugin
export { vercelTemporalRelayAdapter } from './temporal/relay-adapter.js';

// The useChat transport
export type { AblyChatTransport, ChatTransportOptions } from './chat-transport/chat-transport.js';
export { createChatTransport } from './chat-transport/chat-transport.js';
