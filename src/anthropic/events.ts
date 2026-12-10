/**
 * The Anthropic adapter's event union.
 *
 * The union is the Messages API's own stream events, as the SDK declares them,
 * and the API's `error` event, which the SDK throws rather than yields. One
 * event of the adapter's own joins them: `input`, the messages a client
 * publishes to start a turn or answer a tool call, so both directions of a
 * conversation share one adapter.
 */

import type * as Anthropic from '@anthropic-ai/sdk/resources/messages';
import type * as Shared from '@anthropic-ai/sdk/resources/shared';

/** The name of every message the Anthropic adapter publishes. */
export const ANTHROPIC_MESSAGE_NAME = 'anthropic-messages';

/**
 * A Messages stream event as the adapter carries it: the SDK's own event, with
 * every field it declares.
 */
export type AnthropicStreamEvent = Anthropic.RawMessageStreamEvent;

/**
 * The messages a client publishes: a user message to start a turn, or one
 * whose `tool_result` blocks answer the tool calls of the turn before it, in
 * the Messages API's own param type so the agent passes them to the model as
 * they are.
 */
export interface AnthropicInput {
  /** Discriminator, distinct from every Messages stream event type. */
  type: 'input';
  /** The messages. */
  messages: Anthropic.MessageParam[];
}

/**
 * A failed reply: the `error` event the Messages API streams. The SDK throws
 * that event as an `APIError` rather than yielding it, and a stream that fails
 * part-way can end its iteration without throwing at all, so nothing the agent
 * pipes tells a client the reply failed. The agent publishes this event itself
 * when `finalMessage()` rejects, and a client reads it as the end of the reply
 * that was streaming.
 */
export interface AnthropicErrorEvent extends Omit<Shared.ErrorResponse, 'error'> {
  /**
   * The error's type and message. The type is any `ErrorType`, the type an
   * `APIError` reports, which names more types than the SDK's `ErrorObject`,
   * so an agent builds the event from the `type` and `apiMessage` of the
   * `APIError` it caught.
   */
  error: Omit<Shared.ErrorObject, 'type'> & { type: Shared.ErrorType };
}

/** Every event the Anthropic adapter publishes. */
export type AnthropicEvent = AnthropicStreamEvent | AnthropicInput | AnthropicErrorEvent;
