/**
 * Type-level tests: the Vercel adapter carries the AI SDK's `UIMessage` generic
 * parameters (metadata / data parts / tools) through to its event union, so a
 * consumer that supplies concrete types writes them through `write`
 * rather than the SDK defaults (`metadata: unknown`). The `useChat`
 * transport serves a chat of the consumer's own message type as well.
 *
 * The assertions are checked by `pnpm run typecheck` (which includes `test/`).
 * The runtime bodies keep the cases live under `pnpm test`.
 */

import type * as AI from 'ai';
import { describe, expect, expectTypeOf, it } from 'vitest';

import {
  type AblyChatTransport,
  vercelAdapter,
  type VercelEvent,
  vercelTemporalRelayAdapter,
} from '../../../src/vercel/index.js';
import { createMockChannel } from '../../helper/mock-channel.js';

interface MyMetadata {
  userId: string;
}
// Intersect with the SDK base so these satisfy the `extends AI.UIDataTypes` /
// `extends AI.UITools` constraints (a plain interface has no implicit index
// signature and would not be assignable to `Record<string, …>`).
type MyDataParts = AI.UIDataTypes & { chart: { points: number[] } };
type MyTools = AI.UITools & { getWeather: { input: { city: string }; output: { tempC: number } } };
type MyMessage = AI.UIMessage<MyMetadata, MyDataParts, MyTools>;
type MyEvent = VercelEvent<MyMetadata, MyDataParts, MyTools>;

describe('Vercel UIMessage generic threading', () => {
  it('types the metadata on the lifecycle chunks the adapter publishes', () => {
    const adapter = vercelAdapter<MyMetadata, MyDataParts, MyTools>(createMockChannel());
    type Input = Parameters<typeof adapter.send>[0];
    expectTypeOf<Extract<Input, { type: 'start' }>['messageMetadata']>().toEqualTypeOf<MyMetadata | undefined>();
    expect(adapter).toBeDefined();
  });

  it('types the events the adapter publishes with the consumer’s message type', () => {
    const adapter = vercelAdapter<MyMetadata, MyDataParts, MyTools>(createMockChannel());
    type Input = Parameters<typeof adapter.send>[0];
    expectTypeOf<Extract<Input, { type: 'user-message' }>['message']>().toEqualTypeOf<MyMessage>();
    expect(adapter).toBeDefined();
  });

  it('types the events the Temporal relay adapter writes with the consumer’s message type', () => {
    // eslint-disable-next-line unicorn/no-null -- the relay passes null when a route starts
    const adapter = vercelTemporalRelayAdapter<MyMetadata, MyDataParts, MyTools>()(createMockChannel(), null);
    type Input = Parameters<typeof adapter.write>[0]['data'];
    expectTypeOf<Extract<Input, { type: 'user-message' }>['message']>().toEqualTypeOf<MyMessage>();
    expect(adapter).toBeDefined();
  });

  it('types the user message’s metadata with the consumer’s metadata type', () => {
    expectTypeOf<Extract<MyEvent, { type: 'user-message' }>['message']['metadata']>().toEqualTypeOf<
      MyMetadata | undefined
    >();
    const message: MyMessage = { id: 'm1', role: 'user', parts: [{ type: 'text', text: 'hi' }] };
    expect(message.id).toBe('m1');
  });

  it('serves useChat for the consumer’s message type', () => {
    expectTypeOf<AblyChatTransport>().toExtend<AI.ChatTransport<MyMessage>>();
    const message: MyMessage = { id: 'm1', role: 'user', parts: [{ type: 'text', text: 'hi' }] };
    expect(message.role).toBe('user');
  });
});
