import * as Ably from '@ably/pubsub-core';
import type * as TanStack from '@tanstack/ai-client';
import { describe, expect, it, vi } from 'vitest';

import { type AblyConnectionOptions, createAblyConnection } from '../../../src/ag-ui/tanstack/index.js';
import { ErrorCode } from '../../../src/errors.js';
import { type ChannelFixture, channelWith, type Gate, gate } from '../../helper/read-channel.js';
import { nextMacrotask } from '../../helper/streams.js';
import { textRun, THREAD, wireOf } from '../client/fixtures.js';

/** A chunk of a run, as TanStack AI's connections carry it. */
type Chunk = ReturnType<TanStack.SubscribeConnectionAdapter['subscribe']> extends AsyncIterable<infer C> ? C : never;

/** The chunk types of a run that answers in text, as `textRun` builds it with one delta. */
const ONE_DELTA_RUN = ['RUN_STARTED', 'TEXT_MESSAGE_START', 'TEXT_MESSAGE_CONTENT', 'TEXT_MESSAGE_END', 'RUN_FINISHED'];

/** The chunk types of a run that answers in text with two deltas. */
const TWO_DELTA_RUN = [
  'RUN_STARTED',
  'TEXT_MESSAGE_START',
  'TEXT_MESSAGE_CONTENT',
  'TEXT_MESSAGE_CONTENT',
  'TEXT_MESSAGE_END',
  'RUN_FINISHED',
];

/**
 * A response that carries `chunks`, as a connection's `connect()` or
 * `joinRun()` returns one.
 * @param chunks - The chunks.
 * @yields {Chunk} Each chunk.
 */
async function* responseOf(...chunks: Chunk[]): AsyncGenerator<Chunk> {
  // A response's chunks arrive after the request.
  await Promise.resolve();
  yield* chunks;
}

/**
 * The developer's connection, answering every request with an empty
 * response, as a server that publishes the run on the channel does.
 * @returns The connection.
 */
const httpConnection = (): TanStack.ConnectConnectionAdapter => ({ connect: vi.fn(() => responseOf()) });

/** The chunks a read collected, and how it ended. */
interface Read {
  /** The chunks, in order. */
  chunks: Chunk[];
  /** Resolves once the read ends: with `undefined` when it completed, or with its failure. */
  ended: Promise<unknown>;
}

/**
 * Read an iterable in the background, as `ChatClient` does.
 * @param iterable - What to read.
 * @returns The read.
 */
const collect = (iterable: AsyncIterable<Chunk>): Read => {
  const chunks: Chunk[] = [];
  const ended = (async (): Promise<unknown> => {
    try {
      for await (const chunk of iterable) chunks.push(chunk);
      return undefined;
    } catch (error) {
      return error;
    }
  })();
  return { chunks, ended };
};

/**
 * The types of the chunks a read collected.
 * @param chunks - The chunks.
 * @returns Their types, in order.
 */
const typesOf = (chunks: Chunk[]): string[] => chunks.map((chunk) => chunk.type);

/**
 * A connection on the fixture's channel.
 * @param fixture - The thread's channel.
 * @param options - Options to add or override.
 * @returns The connection.
 */
const connectionOn = (
  fixture: ChannelFixture,
  options: Partial<AblyConnectionOptions> = {},
): TanStack.SubscribeConnectionAdapter =>
  createAblyConnection({ channel: fixture.channel, connection: httpConnection(), ...options });

/**
 * Hold the fixture channel's next attach until the returned gate opens.
 * @param fixture - The thread's channel.
 * @returns The gate.
 */
const holdAttach = (fixture: ChannelFixture): Gate => {
  const attaching = gate();
  fixture.channel.attach.mockImplementationOnce(async () => {
    await attaching.promise;
    fixture.channel.state = 'attached';
    fixture.channel.emitStateChange({ current: 'attached', previous: 'attaching', resumed: false });
    // eslint-disable-next-line unicorn/no-null -- ably-js resolves attach with null when it changed nothing
    return null;
  });
  return attaching;
};

/**
 * Create a connection from options as a caller without types could pass them.
 * @param options - The options.
 * @returns The call that creates the connection.
 */
const createWith = (options: object) => () =>
  // CAST: deliberately unchecked options, as a caller without types could pass them.
  createAblyConnection(options as AblyConnectionOptions);

/**
 * The context `ChatClient` sends a run with.
 * @param runId - The run's `runId`.
 * @returns The context.
 */
const runContextOf = (runId: string): TanStack.RunAgentInputContext => ({ threadId: THREAD, runId });

describe('createAblyConnection', () => {
  it('refuses a channel that is not a channel, a connection without connect(), and a joinRun that is not a function', () => {
    const { channel } = channelWith();
    const connection = httpConnection();
    expect(createWith({ channel: {}, connection })).toThrowErrorInfo({ code: ErrorCode.InvalidArgument });
    expect(createWith({ channel, connection: {} })).toThrowErrorInfo({ code: ErrorCode.InvalidArgument });
    expect(createWith({ channel, connection, joinRun: 'r1' })).toThrowErrorInfo({ code: ErrorCode.InvalidArgument });
  });

  it("has hydrate(), cancelRun() and joinRun() only when the developer's connection has them", () => {
    const connection = connectionOn(channelWith());
    expect(connection.hydrate).toBeUndefined();
    expect(connection.cancelRun).toBeUndefined();
    expect(connection.joinRun).toBeUndefined();
  });

  it("calls the developer's connection's hydrate() and cancelRun() as they are", async () => {
    // eslint-disable-next-line unicorn/no-null -- TanStack AI's hydration has null for no run and no interrupts
    const hydration: TanStack.ChatHydrationResult = { messages: [], activeRun: null, interrupts: null };
    const http = {
      connect: vi.fn(() => responseOf()),
      // eslint-disable-next-line @typescript-eslint/require-await -- the server answers at once
      hydrate: vi.fn(async () => hydration),
      cancelRun: vi.fn(async () => {
        await Promise.resolve();
      }),
    };
    const connection = createAblyConnection({ channel: channelWith().channel, connection: http });
    await expect(connection.hydrate?.(THREAD)).resolves.toBe(hydration);
    await connection.cancelRun?.({ runId: 'r1', threadId: THREAD });
    expect(http.hydrate).toHaveBeenCalledWith(THREAD);
    expect(http.cancelRun).toHaveBeenCalledWith({ runId: 'r1', threadId: THREAD });
  });
});

describe('subscribe()', () => {
  it('attaches the channel, and returns each run that starts on it', async () => {
    const fixture = channelWith();
    const read = collect(connectionOn(fixture).subscribe(new AbortController().signal));
    await nextMacrotask();
    expect(fixture.channel.state).toBe('attached');
    fixture.deliver(wireOf([...textRun('r1', 'm1', ['Hello']), ...textRun('r2', 'm2', ['Next'])]).live);
    await nextMacrotask();
    expect(typesOf(read.chunks)).toEqual([...ONE_DELTA_RUN, ...ONE_DELTA_RUN]);
  });

  it('passes over the rest of a run that started before it read the channel', async () => {
    const fixture = channelWith();
    const read = collect(connectionOn(fixture).subscribe(new AbortController().signal));
    await nextMacrotask();
    const { live } = wireOf([...textRun('r1', 'm1', ['Hello', ' world']), ...textRun('r2', 'm2', ['Next'])]);
    fixture.deliver(live.slice(3));
    await nextMacrotask();
    expect(typesOf(read.chunks)).toEqual(ONE_DELTA_RUN);
    expect(read.chunks[0]).toMatchObject({ runId: 'r2' });
  });

  it('ends when its signal aborts, and leaves the channel attached', async () => {
    const fixture = channelWith();
    const subscription = new AbortController();
    const read = collect(connectionOn(fixture).subscribe(subscription.signal));
    await nextMacrotask();
    subscription.abort();
    await expect(read.ended).resolves.toBeUndefined();
    expect(fixture.channel.listener).toBeUndefined();
    expect(fixture.channel.detach).not.toHaveBeenCalled();
    expect(fixture.channel.state).toBe('attached');
  });

  it('reads on when the application detaches the channel and attaches it again, from the next RUN_STARTED', async () => {
    const fixture = channelWith();
    const read = collect(connectionOn(fixture).subscribe(new AbortController().signal));
    await nextMacrotask();
    const { live } = wireOf([...textRun('r1', 'm1', ['Hello', ' world']), ...textRun('r2', 'm2', ['Next'])]);
    fixture.deliver(live.slice(0, 3));
    await fixture.channel.detach();
    await fixture.channel.attach();
    fixture.deliver(live.slice(3));
    await nextMacrotask();
    expect(typesOf(read.chunks)).toEqual([...TWO_DELTA_RUN.slice(0, 3), ...ONE_DELTA_RUN]);
  });

  it('ends without an error when the channel becomes DETACHED with no detach before it', async () => {
    const fixture = channelWith();
    const read = collect(connectionOn(fixture).subscribe(new AbortController().signal));
    await nextMacrotask();
    fixture.channel.state = 'detached';
    fixture.channel.emitStateChange({ current: 'detached', previous: 'attached', resumed: false });
    await expect(read.ended).resolves.toBeUndefined();
    expect(fixture.channel.listener).toBeUndefined();
  });

  it.each([
    { current: 'suspended', previous: 'attached', resumed: false },
    { current: 'failed', previous: 'attached', resumed: false },
    { current: 'attached', previous: 'attached', resumed: false },
  ] satisfies Ably.ChannelStateChange[])(
    'fails with SessionContinuityNotGuaranteed when the channel loses continuity ($current, resumed $resumed)',
    async (stateChange) => {
      const fixture = channelWith();
      const read = collect(connectionOn(fixture).subscribe(new AbortController().signal));
      await nextMacrotask();
      fixture.channel.state = stateChange.current;
      fixture.channel.emitStateChange(stateChange);
      expect(await read.ended).toBeErrorInfo({ code: ErrorCode.SessionContinuityNotGuaranteed });
      expect(fixture.channel.listener).toBeUndefined();
    },
  );

  it("fails with the channel's own error when the channel refuses the attach", async () => {
    const fixture = channelWith();
    fixture.channel.attach.mockRejectedValueOnce(new Ably.ErrorInfo('not permitted', 40160, 401));
    const read = collect(connectionOn(fixture).subscribe(new AbortController().signal));
    expect(await read.ended).toBeErrorInfo({ code: 40160, statusCode: 401 });
  });

  it('fails with MessageDecodeFailed when a message of a run it returns cannot be decoded', async () => {
    const fixture = channelWith();
    const read = collect(connectionOn(fixture).subscribe(new AbortController().signal));
    await nextMacrotask();
    const [started, opened] = wireOf(textRun('r1', 'm1', ['Hello'])).live;
    if (started === undefined || opened === undefined) throw new Error('expected two messages');
    fixture.deliver([started, { ...opened, data: 'not an event' }]);
    expect(await read.ended).toBeErrorInfo({ code: ErrorCode.MessageDecodeFailed });
    expect(typesOf(read.chunks)).toEqual(['RUN_STARTED']);
  });
});

describe('send()', () => {
  it("sends the request through the developer's connection once the channel is attached, and uses none of the response's chunks", async () => {
    const fixture = channelWith();
    const attaching = holdAttach(fixture);
    const http = { connect: vi.fn(() => responseOf(...textRun('r1', 'm1', ['Hello']))) };
    const connection = createAblyConnection({ channel: fixture.channel, connection: http });
    const read = collect(connection.subscribe(new AbortController().signal));
    const run = new AbortController();
    const sent = connection.send([], { model: 'm' }, run.signal, runContextOf('r1'));
    await nextMacrotask();
    expect(http.connect).not.toHaveBeenCalled();
    attaching.open();
    await sent;
    expect(http.connect).toHaveBeenCalledWith([], { model: 'm' }, run.signal, runContextOf('r1'));
    expect(read.chunks).toEqual([]);
  });

  it("rejects with what the developer's connection throws", async () => {
    const fixture = channelWith();
    const failure = new Error('500 from the server');
    const connection = createAblyConnection({
      channel: fixture.channel,
      connection: {
        // eslint-disable-next-line require-yield -- the response fails before its first chunk
        connect: async function* () {
          await Promise.resolve();
          throw failure;
        },
      },
    });
    collect(connection.subscribe(new AbortController().signal));
    await expect(connection.send([], undefined, new AbortController().signal, runContextOf('r1'))).rejects.toBe(
      failure,
    );
  });

  it('rejects with OperationCancelled, named AbortError, when the run is aborted before the channel attached', async () => {
    const fixture = channelWith();
    holdAttach(fixture);
    const http = httpConnection();
    const connection = createAblyConnection({ channel: fixture.channel, connection: http });
    collect(connection.subscribe(new AbortController().signal));
    const run = new AbortController();
    const sent = connection.send([], undefined, run.signal, runContextOf('r1'));
    run.abort();
    const error: unknown = await sent.catch((error_: unknown) => error_);
    expect(error).toBeErrorInfo({ code: ErrorCode.OperationCancelled });
    expect(error).toHaveProperty('name', 'AbortError');
    expect(http.connect).not.toHaveBeenCalled();
  });

  it('leaves the rest of a run out of subscribe() once the run is aborted, as stop() aborts it', async () => {
    const fixture = channelWith();
    const connection = connectionOn(fixture);
    const read = collect(connection.subscribe(new AbortController().signal));
    const run = new AbortController();
    await connection.send([], undefined, run.signal, runContextOf('r1'));
    const { live } = wireOf([...textRun('r1', 'm1', ['Hello', ' world']), ...textRun('r2', 'm2', ['Next'])]);
    fixture.deliver(live.slice(0, 3));
    await nextMacrotask();
    run.abort();
    fixture.deliver(live.slice(3));
    await nextMacrotask();
    expect(typesOf(read.chunks)).toEqual([...TWO_DELTA_RUN.slice(0, 3), ...ONE_DELTA_RUN]);
    expect(read.chunks.at(-1)).toMatchObject({ runId: 'r2' });
  });
});

describe('joinRun()', () => {
  it('returns the run the joinRun option returns, and leaves that run out of subscribe()', async () => {
    const fixture = channelWith();
    const joined = textRun('r1', 'm1', ['Hello', ' world']);
    const joinRun = vi.fn(() => responseOf(...joined));
    const connection = connectionOn(fixture, { joinRun });
    const read = collect(connection.subscribe(new AbortController().signal));
    await nextMacrotask();
    const { live } = wireOf([...joined, ...textRun('r2', 'm2', ['Next'])]);
    fixture.deliver(live.slice(0, 2));
    await nextMacrotask();
    const signal = new AbortController().signal;
    const config: TanStack.ChatRunConfig = { threadId: THREAD, tools: [] };
    const join = collect(connection.joinRun?.('r1', signal, config) ?? responseOf());
    fixture.deliver(live.slice(2));
    await join.ended;
    await nextMacrotask();
    expect(joinRun).toHaveBeenCalledWith('r1', signal, config);
    expect(typesOf(join.chunks)).toEqual(TWO_DELTA_RUN);
    expect(typesOf(read.chunks)).toEqual([...TWO_DELTA_RUN.slice(0, 2), ...ONE_DELTA_RUN]);
  });

  it('leaves the run to subscribe() when the join ends without returning any of it', async () => {
    const fixture = channelWith();
    const connection = connectionOn(fixture, { joinRun: () => responseOf() });
    const read = collect(connection.subscribe(new AbortController().signal));
    await nextMacrotask();
    await collect(connection.joinRun?.('r1') ?? responseOf()).ended;
    fixture.deliver(wireOf(textRun('r1', 'm1', ['Hello'])).live);
    await nextMacrotask();
    expect(typesOf(read.chunks)).toEqual(ONE_DELTA_RUN);
  });

  it("is the developer's connection's joinRun() when the option is omitted", async () => {
    const fixture = channelWith();
    const joined = textRun('r1', 'm1', ['Hello']);
    const http = { connect: vi.fn(() => responseOf()), joinRun: vi.fn(() => responseOf(...joined)) };
    const connection = createAblyConnection({ channel: fixture.channel, connection: http });
    const read = collect(connection.subscribe(new AbortController().signal));
    await nextMacrotask();
    const join = collect(connection.joinRun?.('r1') ?? responseOf());
    fixture.deliver(wireOf(joined).live);
    await join.ended;
    await nextMacrotask();
    expect(http.joinRun).toHaveBeenCalledWith('r1', undefined, undefined);
    expect(typesOf(join.chunks)).toEqual(ONE_DELTA_RUN);
    expect(read.chunks).toEqual([]);
  });
});
