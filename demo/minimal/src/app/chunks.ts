import { VERCEL_MESSAGE_NAME, type VercelEvent } from '@ably/ai-transport/vercel';
import { type InboundMessage, Message } from '@ably/pubsub-device';

/** What the page takes from one message the channel delivered. */
export interface Delivery {
  /** The event the message carries for the page, or `undefined` when it carries none. */
  event: VercelEvent | undefined;
  /**
   * The `requestId` header of the message the delivery belongs to, when it
   * has one. The client stamps it on its prompt and the route on the reply
   * and any abort, so every message of a turn carries the prompt's id.
   */
  requestId?: string;
  /** The Ably message as the channel delivered it. */
  message: InboundMessage;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

/**
 * The `requestId` header of a message. A stream's message carries its headers
 * from the delta that opened it and the patches after it carry none, so the
 * reader takes the id from the message it holds for the serial.
 * @param message - The message as the reader holds it.
 * @returns The request id, or `undefined` for a message without one.
 */
const requestIdOf = (message: InboundMessage): string | undefined => {
  const extras: unknown = message.extras;
  if (!isRecord(extras) || !isRecord(extras.headers)) return undefined;
  const { requestId } = extras.headers;
  return typeof requestId === 'string' ? requestId : undefined;
};

/** The field a delta chunk carries its text in. */
const textFieldOf = (data: Record<string, unknown>): string => ('inputTextDelta' in data ? 'inputTextDelta' : 'delta');

const textOf = (data: unknown, field: string): string =>
  isRecord(data) && typeof data[field] === 'string' ? data[field] : '';

/**
 * Read a channel's messages as the events `vercelAdapter` published.
 *
 * Every message of the adapter's carries one event as its `data`. A stream of
 * deltas shares one message: the first delta creates it, and each later one
 * arrives as a `message.patch` that appends to its text. A message that was
 * patched before this subscription saw it, as after a rewind, arrives whole
 * as a `message.update`. The AI SDK's reducer reads deltas, so the reader
 * keeps each message as it stands, applies each patch with the Pub/Sub SDK's
 * `Message.applyPatch`, and hands on the event with the text that is new.
 * @returns A function that reads one message.
 */
export const createChunkReader = (): ((message: InboundMessage) => Delivery) => {
  const messages = new Map<string, InboundMessage>();
  return (message) => {
    if (message.name !== VERCEL_MESSAGE_NAME || message.serial === undefined) return { event: undefined, message };
    const previous = messages.get(message.serial);
    let current: InboundMessage;
    if (message.action === 'message.patch') {
      // A patch to a message this subscription never received whole.
      if (previous === undefined) return { event: undefined, message };
      current = Message.applyPatch(previous, message);
    } else if (message.action === 'message.create' || message.action === 'message.update') {
      current = message;
    } else {
      return { event: undefined, message };
    }
    messages.set(message.serial, current);
    const data: unknown = current.data;
    if (!isRecord(data) || typeof data.type !== 'string') return { event: undefined, message };
    const field = textFieldOf(data);
    const seen = textOf(previous?.data, field).length;
    // The adapter publishes the AI SDK's chunks and its own `user-message`
    // under this name, so the data is one of them.
    const event = (seen === 0 ? data : { ...data, [field]: textOf(data, field).slice(seen) }) as VercelEvent;
    return { event, requestId: requestIdOf(current), message };
  };
};
