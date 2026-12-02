// OpenAI Responses: an agent adapter and a decoder over its codec
export { openaiAdapter } from './adapter.js';
// eslint-disable-next-line @typescript-eslint/no-deprecated -- openaiAdaptor stays exported as a deprecated alias of openaiAdapter, so code that names it still runs
export { openaiAdaptor } from './adapter.js';
export type { OpenAIEvent, OpenAIInput, OpenAIStreamEvent } from './codec/events.js';
export { openaiDecoder } from './decoder.js';
