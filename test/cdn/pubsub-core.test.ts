import * as Ably from '@ably/pubsub-core';
import { afterEach, describe, expect, it, vi } from 'vitest';

describe('the CDN bundle’s @ably/pubsub-core', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('takes ErrorInfo from the Pub/Sub CDN bundle’s global', async () => {
    class PageErrorInfo extends Ably.ErrorInfo {}
    vi.stubGlobal('AblyPubSub', { ErrorInfo: PageErrorInfo });

    const core = await import('../../src/cdn/pubsub-core.js');

    expect(core.ErrorInfo).toBe(PageErrorInfo);
  });

  it('throws when the Pub/Sub CDN bundle has not been loaded', async () => {
    await expect(import('../../src/cdn/pubsub-core.js')).rejects.toThrow(ReferenceError);
  });
});
