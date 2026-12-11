import * as Ably from '@ably/pubsub-core';
import { describe, expect, it } from 'vitest';

import { unsupportedRelayEvent } from '../../../src/core/adapter/relay-adapter.js';
import { ErrorCode } from '../../../src/errors.js';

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
