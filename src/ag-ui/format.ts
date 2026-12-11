import type * as AGUI from '@ag-ui/core';

import type { EventFormat } from '../core/format.js';
import { writeEvent } from './agent/adapter.js';
import { AG_UI_MESSAGE_NAME } from './events.js';
import { readEvent } from './read.js';

/**
 * The AG-UI adapter's event format: the name of its messages, the write
 * {@link agUiAdapter} makes for each event, and the read that turns each
 * delivery of one of its messages back into an event. Pass it to
 * `createEventReader` to read a channel the adapter writes.
 */
export const agUiFormat: Required<EventFormat<AGUI.Event>> = {
  name: AG_UI_MESSAGE_NAME,
  write: writeEvent,
  read: readEvent,
};
