import * as Ably from '@ably/pubsub-core';
import { describe, expect, it } from 'vitest';

import type { MessageHeaders, RelayEvent } from '../../../src/core/agent/index.js';
import { createRelayAdapter, unsupportedRelayEvent } from '../../../src/core/agent/relay-adapter.js';
import type { EventFormat } from '../../../src/core/format.js';
import { ErrorCode } from '../../../src/errors.js';
import { createMockChannel, headersOf, type MockChannel } from '../../helper/mock-channel.js';
import { nextMacrotask } from '../../helper/streams.js';
import { TEST_MESSAGE_NAME, type TestEvent, testFormat } from '../../helper/test-events.js';

/** The handoff the relay passes when a route starts, and the one a checkpoint with no open stream carries. */
// eslint-disable-next-line unicorn/no-null -- the relay's contract names null for both
const NO_HANDOFF = null;

/**
 * Wrap an event as the relay hands it to an adapter.
 * @param data - The event.
 * @param offset - Its offset in the Workflow Stream.
 * @returns The relay event.
 */
const relayed = (data: TestEvent, offset = 0): RelayEvent<TestEvent> => ({ topic: 'agent', offset, data });

/**
 * A value read back from workflow history: JSON, with no identity shared with what was stored.
 * @param value - The value the relay stored.
 * @returns A copy, as Temporal hands it back.
 */
const throughHistory = <T>(value: T): T => {
  // eslint-disable-next-line unicorn/prefer-structured-clone -- workflow history stores JSON, which structuredClone does not model
  const parsed: unknown = JSON.parse(JSON.stringify(value));
  // CAST: a JSON round trip of a JSON value gives back the same shape.
  return parsed as T;
};

/**
 * The events the mock channel's publishes carried.
 * @param channel - The mock channel.
 * @returns Each publish's data, in order.
 */
const published = (channel: MockChannel): unknown[] => channel.publishCalls.map((m: Ably.Message): unknown => m.data);

const note = (text: string): TestEvent => ({ type: 'note', text });

describe('unsupportedRelayEvent', () => {
  it('is an InvalidArgument whose message gives the reason', () => {
    const error = unsupportedRelayEvent("unknown type 'not-an-event'");

    expect(error).toBeInstanceOf(Ably.ErrorInfo);
    expect(error).toBeErrorInfo({
      code: ErrorCode.InvalidArgument,
      statusCode: 400,
      message: "unable to write event; unknown type 'not-an-event'",
    });
  });

  it('carries the type the relay reads to skip the event', () => {
    expect(unsupportedRelayEvent('no chunk').type).toBe('AblyRelayUnsupportedEvent');
  });
});

describe('createRelayAdapter', () => {
  it('carries a stream that a checkpoint cuts on in the same message', async () => {
    const channel = createMockChannel();
    const factory = createRelayAdapter(testFormat);

    const first = factory(channel, NO_HANDOFF);
    first.write(relayed({ type: 'text-start', id: 'a' }, 0));
    first.write(relayed({ type: 'text-delta', id: 'a', delta: 'Hel' }, 1));
    const checkpoint = await first.flush();

    expect(checkpoint).toEqual({ handoff: { streams: [{ key: 'a', serial: 'serial-2' }] } });

    const second = factory(channel, throughHistory(checkpoint.handoff));
    second.write(relayed({ type: 'text-delta', id: 'a', delta: 'lo' }, 2));
    second.write(relayed({ type: 'text-end', id: 'a' }, 3));
    const closed = await second.close();

    expect(channel.writes.map((w) => [w.kind, w.serial])).toEqual([
      ['publish', 'serial-1'],
      ['open', 'serial-2'],
      ['adopt', 'serial-2'],
      ['patch', 'serial-2'],
      ['update', 'serial-2'],
      ['close', 'serial-2'],
      ['publish', 'serial-3'],
    ]);
    expect(channel.streams[1]?.message.data).toEqual({ type: 'text-delta', id: 'a', delta: 'Hello' });
    expect(closed).toEqual({ handoff: NO_HANDOFF });
  });

  it('carries a stream left open at close on in the same message, through the adapter created from its handoff', async () => {
    const channel = createMockChannel();
    const factory = createRelayAdapter(testFormat);

    const first = factory(channel, NO_HANDOFF);
    first.write(relayed({ type: 'text-delta', id: 'a', delta: 'Hel' }, 0));
    const closed = await first.close();

    expect(closed).toEqual({ handoff: { streams: [{ key: 'a', serial: 'serial-1' }] } });

    const next = factory(channel, throughHistory(closed.handoff));
    next.write(relayed({ type: 'text-delta', id: 'a', delta: 'lo' }, 1));
    await next.flush();

    expect(channel.streams[1]?.message.data).toEqual({ type: 'text-delta', id: 'a', delta: 'Hello' });
  });

  it('opens a new message for a stream whose id a stream cut off before its end used, across a checkpoint', async () => {
    const channel = createMockChannel();
    const factory = createRelayAdapter(testFormat);

    const first = factory(channel, NO_HANDOFF);
    first.write(relayed({ type: 'text-delta', id: '0', delta: 'cut' }, 0));
    const checkpoint = await first.flush();

    const second = factory(channel, throughHistory(checkpoint.handoff));
    second.write(relayed({ type: 'text-start', id: '0' }, 1));
    second.write(relayed({ type: 'text-delta', id: '0', delta: 'turn two' }, 2));
    second.write(relayed({ type: 'text-end', id: '0' }, 3));
    const closed = await second.close();

    expect(channel.writes.filter((w) => w.kind === 'open').map((w) => w.serial)).toEqual(['serial-1', 'serial-3']);
    expect(channel.writes.filter((w) => w.kind === 'patch')).toEqual([]);
    expect(closed).toEqual({ handoff: NO_HANDOFF });
  });

  it('returns nothing from write, as the relay requires', () => {
    const adapter = createRelayAdapter(testFormat)(createMockChannel(), NO_HANDOFF);
    // Typed as the relay calls it: the relay reads what write returns, and fails the activity on a promise.
    const write: (event: RelayEvent<TestEvent>) => unknown = adapter.write.bind(adapter);

    expect(write(relayed(note('hi')))).toBeUndefined();
  });

  it('returns a null handoff when no stream is open', async () => {
    const adapter = createRelayAdapter(testFormat)(createMockChannel(), NO_HANDOFF);
    adapter.write(relayed(note('hi')));

    await expect(adapter.flush()).resolves.toEqual({ handoff: NO_HANDOFF });
  });

  it('refuses a write after close', async () => {
    const channel = createMockChannel();
    const adapter = createRelayAdapter(testFormat)(channel, NO_HANDOFF);
    await adapter.close();

    expect(() => {
      adapter.write(relayed(note('late')));
    }).toThrowErrorInfoWithCode(ErrorCode.StreamClosed);
    await nextMacrotask();
    expect(published(channel)).toEqual([]);
  });

  it('publishes under the format’s name', async () => {
    const channel = createMockChannel();
    const adapter = createRelayAdapter(testFormat)(channel, NO_HANDOFF);
    adapter.write(relayed(note('hi')));
    await adapter.flush();

    expect(channel.publishCalls.map((m) => m.name)).toEqual([TEST_MESSAGE_NAME]);
  });

  it('marks an event of a type the format has no case for as one the relay skips, and carries on', async () => {
    const channel = createMockChannel();
    const adapter = createRelayAdapter(testFormat)(channel, NO_HANDOFF);
    // CAST: the relay does not check event data, so a source can publish anything.
    const unknown = { type: 'not-a-case' } as unknown as TestEvent;

    expect(() => {
      adapter.write(relayed(unknown));
    }).toThrow(
      expect.objectContaining({
        code: ErrorCode.InvalidArgument,
        statusCode: 400,
        message: "unable to write event; unknown type 'not-a-case'",
        type: 'AblyRelayUnsupportedEvent',
      }),
    );
    adapter.write(relayed(note('hi'), 1));
    await expect(adapter.flush()).resolves.toEqual({ handoff: NO_HANDOFF });
    expect(published(channel)).toEqual([note('hi')]);
  });

  it('throws the error the format throws, unmarked, for an event it cannot write for another reason', () => {
    const malformed = new Ably.ErrorInfo('unable to write event; malformed', ErrorCode.InvalidArgument, 400);
    const format: EventFormat<TestEvent> = {
      name: TEST_MESSAGE_NAME,
      write: () => {
        throw malformed;
      },
    };
    const adapter = createRelayAdapter(format)(createMockChannel(), NO_HANDOFF);
    const write = () => {
      adapter.write(relayed(note('hi')));
    };

    expect(write).toThrow(malformed);
    expect(write).toThrow(expect.not.objectContaining({ type: 'AblyRelayUnsupportedEvent' }));
  });

  it("throws the channel's error from the next write, and rejects flush and close with it, after the channel refuses a publish", async () => {
    const channel = createMockChannel();
    const refused = new Ably.ErrorInfo('service unavailable', 50003, 503);
    channel.publish.mockRejectedValueOnce(refused);
    const adapter = createRelayAdapter(testFormat)(channel, NO_HANDOFF);
    adapter.write(relayed(note('hi')));
    await nextMacrotask();

    expect(() => {
      adapter.write(relayed(note('late'), 1));
    }).toThrow(refused);
    await expect(adapter.flush()).rejects.toBe(refused);
    await expect(adapter.close()).rejects.toBe(refused);
  });

  it('aborts at once: a waiting flush rejects, nothing more is written, and a second abort does nothing', async () => {
    const channel = createMockChannel();
    const adapter = createRelayAdapter(testFormat)(channel, NO_HANDOFF);
    adapter.write(relayed(note('one')));
    const flushed = adapter.flush();
    adapter.write(relayed(note('two'), 1));

    adapter.abort();
    adapter.abort();

    await expect(flushed).rejects.toBeErrorInfoWithCode(ErrorCode.OperationCancelled);
    expect(published(channel)).not.toContainEqual(note('two'));
  });

  it('does not throw from abort after the channel stopped it', async () => {
    const channel = createMockChannel();
    channel.publish.mockRejectedValueOnce(new Ably.ErrorInfo('service unavailable', 50003, 503));
    const adapter = createRelayAdapter(testFormat)(channel, NO_HANDOFF);
    adapter.write(relayed(note('hi')));
    await expect(adapter.flush()).rejects.toBeErrorInfoWithCode(50003);

    expect(() => {
      adapter.abort();
    }).not.toThrow();
  });

  it('puts its headers on every message it publishes', async () => {
    const channel = createMockChannel();
    const adapter = createRelayAdapter(testFormat, { headers: { route: 'chat' } })(channel, NO_HANDOFF);
    adapter.write(relayed(note('hi')));
    await adapter.flush();

    expect(channel.publishCalls.map((m) => headersOf(m))).toEqual([{ route: 'chat' }]);
  });

  it('throws InvalidArgument for a bad header when the factory is created', () => {
    // CAST: deliberately outside MessageHeaders to exercise the runtime check.
    const headers = { meta: { nested: true } } as unknown as MessageHeaders;

    expect(() => createRelayAdapter(testFormat, { headers })).toThrowErrorInfoWithCode(ErrorCode.InvalidArgument);
  });

  it('throws InvalidArgument for a handoff no relay adapter returned', () => {
    const factory = createRelayAdapter(testFormat);

    expect(() => factory(createMockChannel(), { streams: 'nope' })).toThrowErrorInfoWithCode(ErrorCode.InvalidArgument);
  });

  it.each([
    ['no name', { name: '', write: testFormat.write }, 'unable to create relay adapter; the format needs a name'],
    [
      'no write function',
      { name: TEST_MESSAGE_NAME },
      'unable to create relay adapter; the format needs a write function',
    ],
  ])('throws InvalidArgument for a format with %s when the factory is created', (_, format, message) => {
    // CAST: deliberately outside EventFormat to exercise the runtime check.
    expect(() => createRelayAdapter(format as unknown as EventFormat<TestEvent>)).toThrowErrorInfo({
      code: ErrorCode.InvalidArgument,
      message,
    });
  });
});
