import type * as Ably from '@ably/pubsub-core';

declare const AblyPubSub: { ErrorInfo: typeof Ably.ErrorInfo };

/**
 * The `ErrorInfo` class of the Pub/Sub CDN bundle the page loaded, which is
 * what `@ably/pubsub-core` resolves to inside a bundle published to Ably's
 * CDN. One class then serves the page's client and the adapter, so an error
 * keeps its code across them.
 */
export const ErrorInfo = AblyPubSub.ErrorInfo;
