// Anthropic Messages: an agent adapter
export { anthropicAdapter } from './agent/adapter.js';
export type { AnthropicErrorEvent, AnthropicEvent, AnthropicInput, AnthropicStreamEvent } from './events.js';
// The name of every message the adapter publishes, which a subscriber tells its messages by
export { ANTHROPIC_MESSAGE_NAME } from './events.js';
// The adapter's event format, which an event reader takes to read what the adapter wrote
export { anthropicFormat } from './format.js';
