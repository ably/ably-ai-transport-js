import { describe, expect, it } from 'vitest';

import { prepareHeaders } from '../../../src/core/agent/headers.js';
import { ErrorCode } from '../../../src/errors.js';

describe('prepareHeaders', () => {
  it('returns undefined for no headers or an empty map', () => {
    // eslint-disable-next-line unicorn/no-useless-undefined -- the argument is required, and undefined is the case under test
    expect(prepareHeaders(undefined)).toBeUndefined();
    expect(prepareHeaders({})).toBeUndefined();
  });

  it('keeps string, number, boolean and null values', () => {
    // eslint-disable-next-line unicorn/no-null -- null is a value Ably stores
    const headers = { s: 'x', n: 1, b: false, z: null };
    expect(prepareHeaders(headers)).toEqual(headers);
  });

  it('drops a key whose value is undefined and keeps the rest', () => {
    expect(prepareHeaders({ keep: 'x', drop: undefined })).toEqual({ keep: 'x' });
    expect(prepareHeaders({ drop: undefined })).toBeUndefined();
  });

  it('throws InvalidArgument naming the key for a value Ably would not store', () => {
    const rejected: unknown[] = [{}, [], () => 'x', Symbol('s')];
    for (const value of rejected) {
      expect(() => prepareHeaders({ ok: 'x', meta: value })).toThrowErrorInfo({
        code: ErrorCode.InvalidArgument,
        statusCode: 400,
        message: "unable to create agent adapter; header 'meta' is not a string, number, boolean or null",
      });
    }
  });
});
