import * as Ably from '@ably/pubsub-core';
import { describe, expect, it } from 'vitest';

import { ErrorCode, errorInfoIs } from '../src/errors.js';

describe('errorInfoIs', () => {
  const error = new Ably.ErrorInfo('unable to test; reason', ErrorCode.WriteFailed, 500);

  it('is true for the code the error has', () => {
    expect(errorInfoIs(error, ErrorCode.WriteFailed)).toBe(true);
  });

  it('is false for any other code', () => {
    expect(errorInfoIs(error, ErrorCode.PipeFailed)).toBe(false);
  });
});
