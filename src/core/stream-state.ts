/**
 * The state of a stream, as its message carries it under
 * `extras.ai.streamState`.
 *
 * A stream of deltas is one message that grows, and Pub/Sub has no field that
 * says a message has stopped growing. So the event writer says it: it opens a
 * stream's message as `streaming`, and sets `complete` or `aborted` with a
 * last update of the message. A message published whole carries no state.
 *
 * Only a writer sets the state. A stream whose writer stopped without ending
 * it, such as a process that died or a writer that was aborted, stays
 * `streaming`, and nothing on the channel says otherwise.
 */

import { isRecord } from '../utils.js';

/**
 * The state of a stream's message: `streaming` while its writer may still
 * append to it, `complete` once the event that ends the stream was written,
 * and `aborted` when the writer gave the stream up before its end.
 */
export type StreamState = 'streaming' | 'complete' | 'aborted';

/**
 * The `extras` of a stream's message in a state: the headers it has, and the
 * state. Every other key is left out, since an update replaces the whole of
 * `extras` and a key Ably added to a message read back is not the writer's to
 * send.
 * @param extras - The message's `extras` as they stand.
 * @param state - The state to carry.
 * @returns The `extras` to write.
 */
export const extrasInState = (extras: unknown, state: StreamState): Record<string, unknown> => {
  const ai = { streamState: state };
  const headers: unknown = isRecord(extras) ? extras.headers : undefined;
  return headers === undefined ? { ai } : { headers, ai };
};

/**
 * Whether a message says its stream has ended, complete or aborted.
 * @param extras - The message's `extras`.
 * @returns True when the message carries a state other than `streaming`. False for a message published whole, which carries none.
 */
export const hasEnded = (extras: unknown): boolean => {
  const ai: unknown = isRecord(extras) ? extras.ai : undefined;
  const state: unknown = isRecord(ai) ? ai.streamState : undefined;
  return state === 'complete' || state === 'aborted';
};
