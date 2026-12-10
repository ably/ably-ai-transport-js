import type * as Ably from '@ably/pubsub-server';
import { createRealtimeClient } from '@ably/pubsub-server';

import { ablyApiKey, isLocalEnvironment, localSandboxRouting, testEndpoint } from './environment.js';
import { randomClientId } from './identifier.js';

const clients: Ably.PubSubRealtimeClient[] = [];

const baseOptions = (options?: Ably.ClientOptions): Ably.ClientOptions => {
  const merged: Ably.ClientOptions = { ...options };
  merged.clientId = merged.clientId ?? randomClientId();
  merged.endpoint = merged.endpoint ?? testEndpoint();
  merged.key = merged.key ?? ablyApiKey();
  merged.useBinaryProtocol = merged.useBinaryProtocol ?? false;
  // Ably rolls the appends and patches a connection publishes to one message
  // within a window (40ms by default) into one delivery, with their appended
  // text joined. The suites assert one `message.patch` per delta, so
  // publishers here turn the rollup off.
  merged.transportParams = merged.transportParams ?? { appendRollupWindow: 0 };
  merged.logHandler =
    merged.logHandler ??
    ((msg) => {
      console.error(msg);
    });
  merged.logLevel = merged.logLevel ?? 1; // error

  if (isLocalEnvironment()) {
    merged.port = 8081;
    merged.tls = false;
  }

  // When provisioned against a local sandbox, route every client at the
  // isolated server that sandbox booted for this app (its own endpoint/port,
  // plaintext ws/http), overriding the cloud endpoint set above.
  const localSandbox = localSandboxRouting();
  if (localSandbox) {
    merged.endpoint = localSandbox.endpoint;
    merged.port = localSandbox.port;
    merged.tls = localSandbox.tls;
  }

  return merged;
};

/**
 * Create a Pub/Sub client with the given options, or sandbox defaults if not specified.
 * Registers the client for cleanup via {@link closeAllClients}.
 * @param options - Optional Ably client options to override defaults.
 * @returns A new Pub/Sub client.
 */
export const pubsubClient = (options?: Ably.ClientOptions): Ably.PubSubRealtimeClient => {
  const client = createRealtimeClient(baseOptions(options));
  clients.push(client);
  return client;
};

/**
 * Close and clean up all clients created via {@link pubsubClient}.
 * Call in `afterEach` to prevent connection leaks between tests.
 */
export const closeAllClients = (): void => {
  for (const client of clients) {
    client.close();
  }
  clients.length = 0;
};
