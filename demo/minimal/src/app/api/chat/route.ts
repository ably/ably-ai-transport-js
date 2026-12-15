/**
 * The agent. The browser has already published the user's message on the
 * channel; it POSTs that message here, the route records it in the
 * conversation the store holds for the channel, and streams the model's reply
 * back over the same channel. Once the reply has landed, the route records
 * the reply and the pipe's last serial in the store.
 *
 * The reply runs to its end whether or not the browser is still waiting for
 * the response: the request only wakes the agent, and the channel carries the
 * reply. A page that is refreshed or closed mid-reply aborts its request, and
 * the page that loads next rewinds the channel and catches up on the reply
 * still streaming.
 */

import { vercelAdapter } from '@ably/ai-transport/vercel';
import { convertToModelMessages, streamText, toUIMessageStream, type UIMessage } from 'ai';
import { createRealtimeClient } from '@ably/pubsub-server';

import { loadConversation, recordMessages } from '../store';
import { createModel } from './model';

interface ChatRequest {
  channelName: string;
  /** The user's new message, already published on the channel. */
  message: UIMessage;
  /** The serial the message's publish returned, where a page that loads mid-reply rewinds to. */
  serial?: string;
}

export async function POST(req: Request) {
  const { channelName, message, serial: promptSerial } = (await req.json()) as ChatRequest;
  // Record the message and an empty placeholder for its reply now, under the
  // id the reply will carry. That fixes the conversation's order before the
  // reply lands: a second turn sent meanwhile goes after the placeholder,
  // and a reply that fails part-way keeps its place, which the page fills
  // when it rewinds the channel. The prompt's serial is recorded with them,
  // so a page that loads while the reply streams rewinds to just after the
  // prompt and receives the whole reply. The model gets the conversation without the
  // placeholders, since a reply still in flight has nothing to say yet.
  const replyId = crypto.randomUUID();
  // The prompt's own id tags every message of the turn: the client stamps it
  // on the prompt, and the reply and any abort carry it too, so the page can
  // tell one reply's chunks from another's.
  const headers = { requestId: message.id };
  recordMessages(channelName, [message, { id: replyId, role: 'assistant', parts: [] }], promptSerial);
  const messages = (loadConversation(channelName)?.messages ?? [message]).filter((m) => m.parts.length > 0);
  const apiKey = process.env.ABLY_API_KEY;
  if (apiKey === undefined) {
    return new Response('ABLY_API_KEY is not set', { status: 500 });
  }

  // A client per request: the agent is short-lived, and one per reply keeps
  // concurrent replies on the same channel from closing each other's client.
  // Ably rolls the appends a connection publishes within 40ms into one
  // delivery; a window of 0 delivers every chunk as its own message.
  const pubsubClient = createRealtimeClient({ key: apiKey, transportParams: { appendRollupWindow: 0 } });
  const adapter = vercelAdapter(pubsubClient.channels.get(channelName));

  try {
    const result = streamText({
      model: createModel(),
      messages: await convertToModelMessages(messages),
    });
    // One Ably operation per chunk: the text streams as appends to one
    // message, and everything else is a publish. Neither the model call nor
    // the pipe takes the request's signal, so a refreshed or closed tab does
    // not cut the reply short.
    // Each reply needs its own message id on its `start` chunk, or every
    // reply merges into the same message on the page; the AI SDK stamps one
    // only when asked.
    // `onEnd` receives the reply the AI SDK assembled from the chunks, which
    // is what the store records. The pipe reads the stream to its end before
    // it resolves, so the callback has run by the time the serial is known.
    let reply: UIMessage | undefined;
    try {
      const { lastPublishSerial } = await adapter.pipe(
        toUIMessageStream({
          stream: result.fullStream,
          originalMessages: messages,
          generateMessageId: () => replyId,
          onEnd: ({ responseMessage }) => {
            reply = responseMessage;
          },
        }),
        { headers },
      );
      // The reply replaces its placeholder. `lastPublishSerial` is undefined
      // only when the pipe published nothing, and then there is no reply to
      // record.
      if (reply !== undefined && lastPublishSerial !== undefined) {
        recordMessages(channelName, [reply], lastPublishSerial);
      }
    } catch (error) {
      // A failed pipe leaves the placeholder empty: a browser
      // that comes back fills it from what did land on the channel. It
      // published no `finish`, so tell every tab the reply has ended; a reply
      // left open would hold every tab's composer, now and after a reload.
      // Best effort: the publish may fail for the same reason the pipe did.
      try {
        await adapter.send({ type: 'abort' }, { headers });
      } catch (sendError) {
        console.error('abort publish failed', sendError);
      }
      console.error('pipe failed', error);
      return new Response(error instanceof Error ? error.message : 'pipe failed', { status: 500 });
    }
    return new Response(null, { status: 204 });
  } finally {
    pubsubClient.close();
  }
}
