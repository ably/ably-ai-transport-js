/**
 * The TanStack AI connection under TanStack AI's own `ChatClient`, which
 * `useChat` wraps, with `fetchServerSentEvents()` as the developer's
 * connection, so TanStack AI's reducer, stop and rejoin run against it.
 */

import type * as AGUI from '@ag-ui/core';
import { EventType } from '@ag-ui/core';
import * as TanStack from '@tanstack/ai-client';
import { afterEach, describe, expect, it, type Mock, vi } from 'vitest';

import { type AblyConnectionOptions, createAblyConnection } from '../../../src/ag-ui/tanstack/index.js';
import { type ChannelFixture, channelWith } from '../../helper/read-channel.js';
import { nextMacrotask } from '../../helper/streams.js';
import { textRun, THREAD, wireOf } from '../client/fixtures.js';

/** The developer's server a test stands in for, as `fetchServerSentEvents()`'s `fetchClient`. */
type Server = Mock<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>;

/**
 * A server that answers each run's `POST` with an empty event stream, as one
 * that publishes the run on the channel does, and the cancel `POST` with 204.
 * @param hydration - What `GET /api/chat?threadId=…` answers with.
 * @returns The server.
 */
const serverWith = (hydration: object = {}): Server =>
  // eslint-disable-next-line @typescript-eslint/require-await -- the server answers at once
  vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === 'GET') return Response.json(hydration);
    if (input === '/api/chat/cancel') return new Response(undefined, { status: 204 });
    return new Response('', { status: 200, headers: { 'content-type': 'text/event-stream' } });
  });

/**
 * The JSON body of a server call.
 * @param server - The server.
 * @param call - Which call, from 0.
 * @returns The parsed body.
 */
const postedBody = (server: Server, call: number): unknown => {
  const body = server.mock.calls[call]?.[1]?.body;
  if (typeof body !== 'string') throw new Error('expected a JSON body');
  return JSON.parse(body);
};

/**
 * The `runId` of the run a server call posted.
 * @param server - The server.
 * @param call - Which call, from 0.
 * @returns The `runId`.
 */
const postedRunId = (server: Server, call = 0): string => {
  // CAST: fetchServerSentEvents() posts the run's input, which carries its runId.
  const { runId } = postedBody(server, call) as { runId: string };
  return runId;
};

/**
 * The text of each assistant message the client holds.
 * @param client - The client.
 * @returns Each assistant message's text, in order.
 */
const replies = (client: TanStack.ChatClient): string[] =>
  client
    .getMessages()
    .flatMap((message) =>
      message.role === 'assistant'
        ? [message.parts.flatMap((part) => (part.type === 'text' ? [part.content] : [])).join('')]
        : [],
    );

/**
 * Let the client's async work run, a macrotask at a time, until `condition`
 * holds.
 * @param condition - What to wait for.
 */
const until = async (condition: () => boolean): Promise<void> => {
  for (let turn = 0; turn < 50 && !condition(); turn += 1) await nextMacrotask();
  expect(condition()).toBe(true);
};

/** The clients a test created, disposed after it. */
const clients: TanStack.ChatClient[] = [];

/**
 * A `ChatClient` on the fixture's channel, sending through
 * `fetchServerSentEvents()` to `server`.
 * @param fixture - The thread's channel.
 * @param server - The server.
 * @param options - Connection options to add, and whether the client hydrates from the server.
 * @returns The client.
 */
const clientOn = (
  fixture: ChannelFixture,
  server: Server,
  options: Partial<AblyConnectionOptions> & { persistence?: boolean } = {},
): TanStack.ChatClient => {
  const { persistence = false, ...connectionOptions } = options;
  const client = new TanStack.ChatClient({
    threadId: THREAD,
    persistence,
    connection: createAblyConnection({
      channel: fixture.channel,
      connection: TanStack.fetchServerSentEvents('/api/chat', { fetchClient: server, cancelUrl: '/api/chat/cancel' }),
      ...connectionOptions,
    }),
  });
  clients.push(client);
  return client;
};

afterEach(() => {
  for (const client of clients.splice(0)) client.dispose();
});

describe('the TanStack AI connection under ChatClient', () => {
  it('shows a run that sendMessage() sends, read from the channel', async () => {
    const fixture = channelWith();
    const server = serverWith();
    const client = clientOn(fixture, server);
    const sending = client.sendMessage('Hi');
    await until(() => server.mock.calls.length === 1);
    expect(fixture.channel.state).toBe('attached');
    fixture.deliver(wireOf(textRun(postedRunId(server), 'm1', ['Hello', ' world'])).live);
    await sending;
    expect(replies(client)).toEqual(['Hello world']);
    expect(client.getStatus()).toBe('ready');
    expect(client.getError()).toBeUndefined();
  });

  it('stop() sends the cancel request, and the reply stays as it was while the rest of the run arrives', async () => {
    const fixture = channelWith();
    const server = serverWith();
    const client = clientOn(fixture, server);
    const sending = client.sendMessage('Hi');
    await until(() => server.mock.calls.length === 1);
    const runId = postedRunId(server);
    const cancelled: AGUI.Event = { type: EventType.RUN_ERROR, message: 'Request aborted', code: 'aborted' };
    const { live } = wireOf([...textRun(runId, 'm1', ['Hello', ' world']).slice(0, -1), cancelled]);
    fixture.deliver(live.slice(0, 3));
    await until(() => replies(client).join('') === 'Hello');
    client.stop();
    fixture.deliver(live.slice(3));
    await sending;
    await until(() => server.mock.calls.length === 2);
    expect(server.mock.calls[1]?.[0]).toBe('/api/chat/cancel');
    expect(postedBody(server, 1)).toEqual({ runId, threadId: THREAD });
    expect(replies(client)).toEqual(['Hello']);
    expect(client.getError()).toBeUndefined();
  });

  it('shows a run in progress through the joinRun option on attach, and runs that start later through subscribe()', async () => {
    const fixture = channelWith();
    // eslint-disable-next-line unicorn/no-null -- TanStack AI's hydration has null for no interrupts
    const server = serverWith({ messages: [], activeRun: { runId: 'r1' }, interrupts: null });
    const inProgress = textRun('r1', 'm1', ['Hello', ' world']);
    const joinRun = vi.fn<(runId: string) => AsyncGenerator<AGUI.Event>>(async function* () {
      await Promise.resolve();
      yield* inProgress;
    });
    const client = clientOn(fixture, server, { joinRun, persistence: true });
    client.subscribe();
    client.attach();
    await until(() => joinRun.mock.calls.length === 1);
    expect(joinRun.mock.calls[0]?.[0]).toBe('r1');
    // The channel carries the run the join returns, and then a run another tab sent.
    fixture.deliver(wireOf([...inProgress, ...textRun('r2', 'm2', ['Next'])]).live);
    await until(() => replies(client).length === 2 && !client.getSessionGenerating());
    expect(replies(client)).toEqual(['Hello world', 'Next']);
  });
});
