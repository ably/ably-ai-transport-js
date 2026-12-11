// OpenAI Responses: an agent adapter
export { openaiAdapter } from './agent/adapter.js';
// eslint-disable-next-line @typescript-eslint/no-deprecated -- openaiAdaptor stays exported as a deprecated alias of openaiAdapter, so code that names it still runs
export { openaiAdaptor } from './agent/adapter.js';
export type { OpenAIEvent, OpenAIInput, OpenAIStreamEvent } from './events.js';
// The name of every message the adapter publishes, which a subscriber tells its messages by
export { OPENAI_MESSAGE_NAME } from './events.js';
// The adapter's event format, which an event reader takes to read what the adapter wrote
export { openaiFormat } from './format.js';
