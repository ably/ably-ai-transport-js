# Minimal demo

One Next.js page that streams a chat reply over Ably with `@ably/ai-transport` and the Vercel AI SDK.

> [!WARNING]
> This demo is a sample, not a production application. To keep the integration easy to follow, it leaves out authentication, rate limiting and durable storage: any caller can read or write any conversation through `/api/messages` and `/api/chat`, and `/api/auth/ably-token` issues a token for every `ai:*` channel. An application built on AI Transport authenticates its endpoints, ties each conversation to the user who owns it, and gives each user a token for their own channels only. See [token authentication](https://ably.com/docs/auth/token) and [capabilities](https://ably.com/docs/auth/capabilities).

The browser publishes the user's message on the channel with `vercelAdapter(channel).write`, then POSTs it to `/api/chat`. The route adds it to the conversation the server holds for the channel, runs `streamText` and pipes the AI SDK's chunk stream through `vercelAdapter` on the same channel. Every tab on the channel subscribes to it with the Pub/Sub SDK, reads each message's chunk, applying the patches that grow a stream's text with `Message.applyPatch`, and merges the chunks with the AI SDK's own `readUIMessageStream`, so the reply streams to all of them at once, and a tab opened mid-reply picks the stream up where it is.

The server keeps each channel's conversation in memory. The route records the user's message and an empty placeholder for its reply when the request arrives, with the serial the message's publish returned, and the reply itself once its pipe resolves, with the serial of the reply's last message. Records merge by message id, so the conversation's order is fixed before a reply arrives, two turns in flight at once each keep their place, and a reply that fails part-way keeps a place the page fills from the channel. A page that loads reads the stored conversation from `/api/messages`, then gets the channel with `rewind` set to the stored serial. On attach the platform delivers everything after that serial, then live messages, in channel order, through one subscription: a refresh shows the whole conversation, and a tab opened or refreshed mid-reply, the first reply included, picks the stream up where it is. The route does not tie the reply to its request, so a refresh or a closed tab does not stop the agent. While a reply streams, from its `start` chunk to its `finish`, the header says so and the composer is held; a route whose pipe fails publishes an `abort` chunk so every tab lets go. Stop, in place of Send while a reply streams, publishes a `cancel` message on the channel with the reply's `requestId` header. The route subscribes to `cancel` before it starts the reply and aborts the model call when one arrives for its turn; the AI SDK then ends the reply with its own `abort` chunk, the pipe publishes it, and the store records the reply as far as it got. Any tab on the channel can stop a reply. The store lives for the life of the server process; with nothing stored, the page attaches with no rewind.

## Run it

The demo streams on `ai:*` channels, which need the `mutableMessages` channel rule. A new Ably app comes with that rule on the `ai` namespace, so there is nothing to do. An app made before the rule existed needs it added once, or the first append fails with error `93002` and no tokens reach the page. See [configure channel rules](https://ably.com/docs/ai-transport/getting-started/channel-rules).

```bash
cp .env.local.example .env.local   # add your Ably API key; MOCK_LLM=1 needs no model key
pnpm install
pnpm run dev
```

Open http://localhost:3000, send a message, and watch the reply stream. Open the same URL in a second tab to watch it there too.

## What is in it

- `src/app/api/chat/route.ts` subscribes to `cancel` on the channel, pipes `toUIMessageStream(streamText(...))` through `vercelAdapter`, aborting the model call on a cancel for its turn, then records the reply and the pipe's serial.
- `src/app/api/chat/model.ts` picks the model: the mock when `MOCK_LLM=1`, otherwise Anthropic or OpenAI, whichever key is set.
- `src/app/api/store.ts` is the in-memory store, one conversation per channel.
- `src/app/api/messages/route.ts` returns a channel's stored conversation and serial.
- `src/app/api/auth/ably-token/route.ts` issues Ably token requests for the browser.
- `src/app/page.tsx` reads the stored conversation, then mounts `PubSubClientProvider` and a `ChannelProvider` that rewinds the channel to the stored serial. When the channel loses continuity, it detaches the channel, reads the store again and remounts the chat on the newer serial.
- `src/app/chunks.ts` reads the chunk each channel message carries, with the text a patch or an update adds, and the request id of the message it belongs to.
- `src/app/chat.tsx` subscribes to the rewound channel, sends the user message through `vercelAdapter` and its serial to the route, merges the agent's chunks with `readUIMessageStream`, publishes `cancel` from Stop, and shows the channel state.
