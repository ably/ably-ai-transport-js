import type * as AGUI from '@ag-ui/core';
import { EventType } from '@ag-ui/core';
import { describe, expect, it } from 'vitest';

import { agUiAdapter } from '../../../src/ag-ui/agent/adapter.js';
import { ErrorCode } from '../../../src/errors.js';
import { createMockChannel } from '../../helper/mock-channel.js';
import { streamOf } from '../../helper/streams.js';
import { at, textRun } from '../fixtures.js';

/**
 * A delta of one stream, for the tests of the adapter's operations.
 * @param text - The delta's text.
 * @returns The event.
 */
const streamedDelta = (text: string): AGUI.Event => ({
  type: EventType.TEXT_MESSAGE_CONTENT,
  messageId: 'm1',
  delta: text,
});

describe('the AG-UI agent adapter', () => {
  describe('its operations', () => {
    const open = { streams: [{ key: 'text:m1', serial: 'serial-1' }] };

    it('send publishes a whole event and refuses a delta', async () => {
      const channel = createMockChannel();
      const adapter = agUiAdapter(channel);
      await expect(adapter.send(at(textRun, 0))).resolves.toEqual({ serial: 'serial-1' });
      await expect(adapter.send(streamedDelta('a'))).rejects.toBeErrorInfoWithCode(ErrorCode.InvalidArgument);
      expect(channel.writes.map((w) => w.kind)).toEqual(['publish']);
    });

    it('pipe and pipeEach each write a stream and let go of it', async () => {
      const channel = createMockChannel();
      const adapter = agUiAdapter(channel);
      await expect(adapter.pipe(streamOf(streamedDelta('a'), streamedDelta('b')))).resolves.toEqual({
        lastPublishSerial: 'serial-1',
        serial: 'serial-1',
      });
      expect(channel.streams[0]?.message.data).toEqual(streamedDelta('ab'));
      expect(channel.streams[0]?.closed).toBe(true);
      const serials: (string | undefined)[] = [];
      for await (const { serial } of adapter.pipeEach(streamOf(streamedDelta('c')))) serials.push(serial);
      expect(serials).toEqual(['serial-2']);
      expect(channel.streams[1]?.closed).toBe(true);
    });

    it('a writer flushes and closes the streams its writes opened', async () => {
      const channel = createMockChannel();
      const writer = agUiAdapter(channel).newWriter();
      writer.write(streamedDelta('a'));
      await expect(writer.flush()).resolves.toEqual({ serial: 'serial-1', handoff: open });
      writer.write(streamedDelta('b'));
      expect(channel.streams[0]?.closed).toBe(false);
      await expect(writer.close()).resolves.toEqual({ serial: 'serial-1', handoff: open });
      expect(channel.streams[0]?.message.data).toEqual(streamedDelta('ab'));
      expect(channel.streams[0]?.closed).toBe(true);
    });

    it('abort stops a writer, and an `await using` block closes one', async () => {
      const channel = createMockChannel();
      const adapter = agUiAdapter(channel);
      const stopped = adapter.newWriter();
      stopped.write(streamedDelta('a'));
      await stopped.flush();
      stopped.abort();
      expect(channel.streams[0]?.aborted).toBe(true);
      expect(() => {
        stopped.write(streamedDelta('b'));
      }).toThrowErrorInfoWithCode(ErrorCode.StreamClosed);

      const leave = async (): Promise<void> => {
        await using scoped = adapter.newWriter();
        scoped.write(streamedDelta('a'));
      };
      await leave();
      expect(channel.streams[1]?.closed).toBe(true);
    });

    it('writes its headers on a publish and on the message a stream opens', async () => {
      const channel = createMockChannel();
      const adapter = agUiAdapter(channel, { headers: { turn: 't1' } });
      await adapter.pipe(streamOf(at(textRun, 0), streamedDelta('a')));
      expect(
        channel.writes.map((w): [string, unknown] => [w.kind, 'message' in w ? w.message?.extras : undefined]),
      ).toEqual([
        ['publish', { headers: { turn: 't1' } }],
        ['open', { headers: { turn: 't1' }, ai: { streamState: 'streaming' } }],
        ['update', { headers: { turn: 't1' }, ai: { streamState: 'aborted' } }],
        ['close', undefined],
      ]);
    });

    it("lays a call's headers over its own, for a send and for a pipe", async () => {
      const channel = createMockChannel();
      const adapter = agUiAdapter(channel, { headers: { turn: 't1', region: 'eu' } });
      await adapter.send(at(textRun, 0), { headers: { turn: 't2' } });
      await adapter.pipe(streamOf(streamedDelta('a')), { headers: { requestId: 'r1' } });
      expect(
        channel.writes.map((w): [string, unknown] => [w.kind, 'message' in w ? w.message?.extras : undefined]),
      ).toEqual([
        ['publish', { headers: { turn: 't2', region: 'eu' } }],
        ['open', { headers: { turn: 't1', region: 'eu', requestId: 'r1' }, ai: { streamState: 'streaming' } }],
        ['update', { headers: { turn: 't1', region: 'eu', requestId: 'r1' }, ai: { streamState: 'aborted' } }],
        ['close', undefined],
      ]);
    });

    it('carries on the streams of a handoff in the writer that adopts it', async () => {
      const channel = createMockChannel();
      const first = agUiAdapter(channel).newWriter();
      first.write(streamedDelta('a'));
      const { serial: opened, handoff } = await first.close();
      const second = agUiAdapter(channel).adoptWriter(handoff);
      second.write(streamedDelta('b'));
      await expect(second.flush()).resolves.toEqual({ serial: opened, handoff });
      expect(channel.getMessage).toHaveBeenCalledWith(opened);
      expect(channel.writes.filter((w) => w.kind === 'open')).toHaveLength(1);
      expect(channel.streams.at(-1)?.serial).toBe(opened);
      expect(channel.streams.at(-1)?.message.data).toEqual(streamedDelta('ab'));
    });
  });
});
