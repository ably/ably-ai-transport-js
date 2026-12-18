// The Vercel AI SDK: an agent adapter over its `UIMessageChunk`s
export { vercelAdapter } from './adapter.js';
// eslint-disable-next-line @typescript-eslint/no-deprecated -- vercelAdaptor stays exported as a deprecated alias of vercelAdapter, so code that names it still runs
export { vercelAdaptor } from './adapter.js';
export type { VercelCrossMajorChunk, VercelEvent, VercelUserMessage } from './codec/events.js';
// The name of every message the adapter publishes, which a subscriber tells its messages by
export { VERCEL_MESSAGE_NAME } from './codec/events.js';
// The adapter's event format, which an event reader takes to read what the adapter wrote
export { vercelFormat } from './format.js';

// The relay adapter for Temporal's AI SDK plugin
export { vercelTemporalRelayAdapter } from './temporal/relay-adapter.js';

// The useChat transport
export type { AblyChatTransport, ChatTransportOptions } from './chat-transport/chat-transport.js';
export { createChatTransport } from './chat-transport/chat-transport.js';
