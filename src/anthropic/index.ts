// Anthropic Messages: an agent adapter
export { anthropicAdapter } from './adapter.js';
// eslint-disable-next-line @typescript-eslint/no-deprecated -- anthropicAdaptor stays exported as a deprecated alias of anthropicAdapter, so code that names it still runs
export { anthropicAdaptor } from './adapter.js';
export type { AnthropicErrorEvent, AnthropicEvent, AnthropicInput, AnthropicStreamEvent } from './codec/events.js';
// The name of every message the adapter publishes, which a subscriber tells its messages by
export { ANTHROPIC_MESSAGE_NAME } from './codec/events.js';
// The adapter's event format, which an event reader takes to read what the adapter wrote
export { anthropicFormat } from './format.js';
