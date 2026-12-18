import { describe, expect, it } from 'vitest';

import { prepareHeaders } from '../../../src/core/adapter/headers.js';
import { ErrorCode } from '../../../src/errors.js';

describe('prepareHeaders', () => {
  it('returns undefined for no headers or an empty map', () => {
    expect(prepareHeaders(undefined, 'pipe')).toBeUndefined();
    expect(prepareHeaders({}, 'pipe')).toBeUndefined();
  });

  it('keeps string, number, boolean and null values', () => {
    // eslint-disable-next-line unicorn/no-null -- null is a value Ably stores
    const headers = { s: 'x', n: 1, b: false, z: null };
    expect(prepareHeaders(headers, 'pipe')).toEqual(headers);
  });

  it('drops a key whose value is undefined and keeps the rest', () => {
    expect(prepareHeaders({ keep: 'x', drop: undefined }, 'pipe')).toEqual({ keep: 'x' });
    expect(prepareHeaders({ drop: undefined }, 'pipe')).toBeUndefined();
  });

  it('throws InvalidArgument naming the key for a value Ably would not store', () => {
    const rejected: unknown[] = [{}, [], () => 'x', Symbol('s')];
    for (const value of rejected) {
      expect(() => prepareHeaders({ ok: 'x', meta: value }, 'create agent adapter')).toThrowErrorInfo({
        code: ErrorCode.InvalidArgument,
        statusCode: 400,
        message: "unable to create agent adapter; header 'meta' is not a string, number, boolean or null",
      });
    }
  });

  it('names the call the headers were given to', () => {
    expect(() => prepareHeaders({ meta: {} }, 'pipe')).toThrowErrorInfo({
      message: "unable to pipe; header 'meta' is not a string, number, boolean or null",
    });
  });
});
