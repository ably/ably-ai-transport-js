// AG-UI: an agent adapter
export { agUiAdapter } from './agent/adapter.js';
// eslint-disable-next-line @typescript-eslint/no-deprecated -- agUiAdaptor stays exported as a deprecated alias of agUiAdapter, so code that names it still runs
export { agUiAdaptor } from './agent/adapter.js';
// The name of every message the adapter publishes, which a subscriber tells its messages by
export { AG_UI_MESSAGE_NAME } from './events.js';
// The adapter's event format, which an event reader takes to read what the adapter wrote
export { agUiFormat } from './format.js';
