import * as Ably from '@ably/pubsub-core';
import { describe, expect, it } from 'vitest';

import { diffMessage } from '../../../src/core/client/message-diff.js';

/**
 * A message's data with operations applied, as the Pub/Sub SDK applies a patch.
 * @param held - The data before.
 * @param operations - The operations.
 * @returns The data after.
 */
const applied = (held: unknown, operations: Ably.MessagePatchDataOperation[]): unknown =>
  Ably.applyMessagePatch({ data: held }, { action: 'message.patch', patches: { data: operations } }).data;

describe('diffMessage', () => {
  it('gives no operations for data that did not change', () => {
    // eslint-disable-next-line unicorn/no-null -- a message's JSON data can hold null
    const data = { type: 'text-delta', id: 't1', delta: 'Hel', parts: [{ text: 'x' }], count: 1, done: null };

    expect(diffMessage(data, structuredClone(data))).toEqual([]);
  });

  it('gives an append of the added text for a string the delivered string extends', () => {
    expect(diffMessage({ id: 't1', delta: 'Hel' }, { id: 't1', delta: 'Hello there' })).toEqual([
      { op: 'append', path: '/delta', data: 'lo there' },
    ]);
  });

  it('gives a set for a string that changed any other way', () => {
    expect(diffMessage({ status: 'pending', text: 'Hello' }, { status: 'running', text: 'Hell' })).toEqual([
      { op: 'set', path: '/status', data: 'running' },
      { op: 'set', path: '/text', data: 'Hell' },
    ]);
  });

  it('gives a set for any other value that differs, a remove for a key taken away and a set for a key added', () => {
    expect(
      diffMessage(
        // eslint-disable-next-line unicorn/no-null -- a message's JSON data can hold null
        { count: 1, done: false, usage: null, gone: 'x', kept: 'y' },
        { count: 2, done: true, usage: { tokens: 3 }, kept: 'y', added: ['a'] },
      ),
    ).toEqual([
      { op: 'set', path: '/count', data: 2 },
      { op: 'set', path: '/done', data: true },
      { op: 'set', path: '/usage', data: { tokens: 3 } },
      { op: 'remove', path: '/gone' },
      { op: 'set', path: '/added', data: ['a'] },
    ]);
  });

  it('compares nested objects key by key, escaping a key as a JSON Pointer does', () => {
    expect(diffMessage({ delta: { 'a/b': 'Hel', 'c~d': 1 } }, { delta: { 'a/b': 'Hello', 'c~d': 2 } })).toEqual([
      { op: 'append', path: '/delta/a~1b', data: 'lo' },
      { op: 'set', path: '/delta/c~0d', data: 2 },
    ]);
  });

  it('compares arrays of the same length element by element', () => {
    expect(diffMessage({ parts: [{ text: 'x' }, { text: 'y' }] }, { parts: [{ text: 'x' }, { text: 'yz' }] })).toEqual([
      { op: 'append', path: '/parts/1/text', data: 'z' },
    ]);
  });

  it('gives one set of the whole array for an array whose length changed', () => {
    expect(diffMessage({ parts: ['a'] }, { parts: ['a', 'b'] })).toEqual([
      { op: 'set', path: '/parts', data: ['a', 'b'] },
    ]);
  });

  it('gives a set for a value whose kind changed', () => {
    expect(diffMessage({ a: ['x'], b: { c: 1 }, d: 'text' }, { a: { 0: 'x' }, b: [1], d: 5 })).toEqual([
      { op: 'set', path: '/a', data: { 0: 'x' } },
      { op: 'set', path: '/b', data: [1] },
      { op: 'set', path: '/d', data: 5 },
    ]);
  });

  it('gives an operation with no path for data that changes as a whole', () => {
    expect(diffMessage('Hel', 'Hello')).toEqual([{ op: 'append', data: 'lo' }]);
    expect(diffMessage('Hello', { text: 'Hello' })).toEqual([{ op: 'set', data: { text: 'Hello' } }]);
    expect(diffMessage({ text: 'Hello' }, ['Hello'])).toEqual([{ op: 'set', data: ['Hello'] }]);
  });

  it.each([
    ['an append', { delta: 'Hel' }, { delta: 'Hello' }],
    ['a set beside an append', { status: 'pending', text: 'Hel' }, { status: 'running', text: 'Hello' }],
    ['a key removed and a key added', { a: 1, b: 2 }, { b: 2, c: { d: [1, 2] } }],
    [
      'nested changes',
      // eslint-disable-next-line unicorn/no-null -- a message's JSON data can hold null
      { m: { parts: [{ t: 'a' }, { t: 'b' }], n: null } },
      { m: { parts: [{ t: 'ab' }, { t: 'c' }], n: 0 } },
    ],
    ['an array that grew', { parts: [1] }, { parts: [1, 2, 3] }],
    ['a key that needs escaping', { 'a/b~c': 'x' }, { 'a/b~c': 'xy' }],
    ['data that changes as a whole', { a: 1 }, 'text'],
  ])('gives operations that take the held data to the delivered data: %s', (_, held, delivered) => {
    expect(applied(held, diffMessage(held, delivered))).toEqual(delivered);
  });
});
