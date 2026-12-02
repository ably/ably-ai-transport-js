// Anthropic Messages: an agent adapter and a decoder over its codec
export { anthropicAdapter } from './adapter.js';
// eslint-disable-next-line @typescript-eslint/no-deprecated -- anthropicAdaptor stays exported as a deprecated alias of anthropicAdapter, so code that names it still runs
export { anthropicAdaptor } from './adapter.js';
export type { AnthropicErrorEvent, AnthropicEvent, AnthropicInput, AnthropicStreamEvent } from './codec/events.js';
export { anthropicDecoder } from './decoder.js';
