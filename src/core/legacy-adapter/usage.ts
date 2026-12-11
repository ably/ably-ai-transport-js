/**
 * Usage reporting: tells Ably which adapter and which release of this SDK an
 * agent runs, through the Ably-Agent string that Ably's analytics already
 * count.
 *
 * An adapter only publishes, appends and updates, and a publish does not
 * attach the channel, so an agent sends no attach that could carry the
 * string. Instead, on its first write the adapter adds its agents to the
 * channel's client options and sends one `/time` request through the
 * client's `request()`, which signs it with the client's key or token, so the
 * Ably-Agent header it carries counts against the client's app. (The client's
 * own `time()` sends no credentials.) The agents stay on the client, so its later
 * requests and connections carry them too, and a client that already carries
 * them sends no second request.
 *
 * This reads `client`, an ably-js internal, off the channel. A channel
 * without a client that looks like ably-js's (a test double, a wrapper) is
 * written to as usual and nothing is reported.
 */

import type * as Ably from '@ably/pubsub-core';

import { type Logger } from '../../logger.js';
import { errorMessage } from '../../utils.js';
import { VERSION } from '../../version.js';
import type { ChannelWriter } from './message-stream.js';

/** The Ably-Agent identifier of this SDK, as registered in ably-common's `agents.json`. */
export const SDK_AGENT = 'ai-transport-js';

/**
 * The REST protocol version the `/time` request names. `request()` requires
 * one, the client does not expose its own, and `/time` answers the same on
 * every version.
 */
const TIME_PROTOCOL_VERSION = 6;

/** The fields of a `request()` response the report reads. */
type TimeResponse = Pick<Ably.HttpPaginatedResponse, 'success' | 'statusCode' | 'errorCode' | 'errorMessage'>;

/** The part of an ably-js client the report uses. */
interface AgentClient {
  options: { agents?: Record<string, string | boolean | undefined> };
  request(method: string, path: string, version: number): Promise<TimeResponse>;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

/**
 * The ably-js client behind a channel, if the channel has one.
 * @param channel - The channel the adapter writes to.
 * @returns The client, or `undefined` when the channel has none that looks like ably-js's.
 */
const clientOf = (channel: ChannelWriter): AgentClient | undefined => {
  // CAST: `client` is an ably-js internal the public channel type does not name; its shape is checked below.
  const client = (channel as { client?: unknown }).client;
  if (!isObject(client) || typeof client.request !== 'function' || !isObject(client.options)) return undefined;
  const { agents } = client.options;
  if (agents !== undefined && !isObject(agents)) return undefined;
  // CAST: checked above: `request` is a function, and `options.agents` is absent or an object.
  return client as unknown as AgentClient;
};

/**
 * Send one signed `/time` request carrying the agents. Best-effort: a failed
 * request is logged and dropped, since it affects nothing the agent writes.
 * `request()` resolves on an HTTP error status and rejects only when no
 * response came back, so both are failures here.
 * @param client - The client.
 * @param logger - The adapter's logger.
 */
const sendTime = async (client: AgentClient, logger: Logger): Promise<void> => {
  try {
    const response = await client.request('get', '/time', TIME_PROTOCOL_VERSION);
    if (!response.success) {
      logger.warn('reportUsage(); time request failed', {
        statusCode: response.statusCode,
        errorCode: response.errorCode,
        error: response.errorMessage,
      });
      return;
    }
    logger.debug('reportUsage(); reported');
  } catch (error) {
    logger.warn('reportUsage(); time request failed', { error: errorMessage(error) });
  }
};

/**
 * Add this SDK's agent and the adapter's to the channel's client, and send
 * the `/time` request that reports them, unless the client already carries
 * both.
 * @param channel - The channel the adapter writes to.
 * @param adapterAgent - The adapter's Ably-Agent identifier.
 * @param logger - The adapter's logger.
 */
const reportUsage = (channel: ChannelWriter, adapterAgent: string, logger: Logger): void => {
  logger.trace('reportUsage();', { adapterAgent });
  const client = clientOf(channel);
  if (client === undefined) {
    logger.debug('reportUsage(); the channel has no client to report through');
    return;
  }
  const agents = client.options.agents ?? {};
  if (agents[SDK_AGENT] === VERSION && adapterAgent in agents) {
    logger.debug('reportUsage(); the client already carries the agents');
    return;
  }
  client.options.agents = { ...agents, [SDK_AGENT]: VERSION, [adapterAgent]: undefined };
  // Fire-and-forget: the write that triggered the report must not wait on an
  // extra HTTP request, and sendTime logs its own failure.
  void sendTime(client, logger);
};

/**
 * Wrap a channel so the first write through it reports usage once.
 * @param channel - The channel the adapter writes to.
 * @param adapterAgent - The adapter's Ably-Agent identifier.
 * @param logger - The adapter's logger.
 * @returns A channel that writes through to `channel`.
 */
export const withUsageReport = (channel: ChannelWriter, adapterAgent: string, logger: Logger): ChannelWriter => {
  let reported = false;
  const reportOnce = (): void => {
    if (reported) return;
    reported = true;
    reportUsage(channel, adapterAgent, logger);
  };
  return {
    publish: async (message) => {
      reportOnce();
      return channel.publish(message);
    },
    appendMessage: async (message) => {
      reportOnce();
      return channel.appendMessage(message);
    },
    updateMessage: async (message) => {
      reportOnce();
      return channel.updateMessage(message);
    },
    ...(channel.getMessage === undefined ? {} : { getMessage: channel.getMessage.bind(channel) }),
  };
};
