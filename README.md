![Ably AI Transport Header](/images/JavaScriptSDK-AITransport-github.png)
[![npm version](https://img.shields.io/npm/v/@ably/ai-transport.svg?style=flat)](https://www.npmjs.com/package/@ably/ai-transport)
[![License](https://img.shields.io/github/license/ably/ably-ai-transport-js.svg)](https://github.com/ably/ably-ai-transport-js/blob/main/LICENSE)

# Ably AI Transport JavaScript SDK

Ably AI Transport carries an AI agent's output over an Ably channel. Your agent pipes LLM output to clients over Ably messages, and every client on the channel receives each event as it is produced, in realtime. A client that reconnects picks up where it left off, and a conversation is available on all the user's devices.

Your application holds the channel through the Ably Pub/Sub SDK. On the agent, an adapter publishes an LLM's events onto that channel through the Pub/Sub SDK's message streams: each event is a message whose `data` is the event as the provider produced it, and a stream of text deltas is one message that grows by patches. In the client, your application subscribes to the channel with the Pub/Sub SDK and reads the events straight off the messages, live or from history, then merges them into its own messages. The SDK includes an adapter for the Vercel AI SDK, the OpenAI Responses API, the Anthropic Messages API and AG-UI, and a `useChat` transport for the Vercel AI SDK, and you can write an adapter for your own format with `createAgentAdapter`. Everything is built on [Ably](https://ably.com/) channels, so ordering, persistence, history, and presence come from the platform rather than from your application code.

> [!NOTE]
> From 1.0.0, the SDK follows semantic versioning, so a breaking change comes in a new major version. [CHANGELOG.md](./CHANGELOG.md) records what moved in each release, and the migration guides walk through each move: [0.9.0 to 0.10.0](./docs/migrations/0.9.0-to-0.10.0.md), [0.10.0 to 0.11.0](./docs/migrations/0.10.0-to-0.11.0.md) for the Ably Pub/Sub v3 packages, [0.11.0 to 1.0.0](./docs/migrations/0.11.0-to-1.0.0.md) for the move from the transport to adapters and decoders, and [1.x to 2.0.0](./docs/migrations/1.x-to-2.0.0.md) for the move from codecs and decoders to Pub/Sub message streams.

Find out more:

- [Ably AI Transport docs.](https://ably.com/docs/ai-transport)
- [Ably AI Transport examples.](https://ably.com/examples?product=ai_transport)

---

## Getting started

Everything you need to get started with Ably AI Transport:

- [Get started with the Core SDK.](https://ably.com/docs/ai-transport/getting-started/core-sdk)
- [Get started with Vercel AI SDK.](https://ably.com/docs/ai-transport/getting-started/vercel-ai-sdk)

---

## Supported platforms

Ably aims to support a wide range of platforms. If you experience any compatibility issues, open an issue in the repository or contact [Ably support](https://ably.com/support).

This SDK supports the following platforms:

| Platform      | Support                                                                                                              |
| ------------- | -------------------------------------------------------------------------------------------------------------------- |
| Node.js       | Version 22 or newer.                                                                                                 |
| Browsers      | All major desktop and mobile browsers, including Chrome, Firefox, Edge, and Safari.                                  |
| TypeScript    | Fully supported, the library is written in TypeScript and ships its own type definitions.                            |
| Vercel AI SDK | Versions 6 and 7, through `@ably/ai-transport/vercel`.                                                               |
| OpenAI        | The Responses API, through `@ably/ai-transport/openai`.                                                              |
| AG-UI         | Version 1 events, through `@ably/ai-transport/ag-ui`, and an AG-UI agent, through `@ably/ai-transport/ag-ui/client`. |
| Anthropic     | The Messages API, `@anthropic-ai/sdk` version 1, through `@ably/ai-transport/anthropic`.                             |

The Ably Pub/Sub SDK version 3, at a release that has message streams and message patches, is required in every case: `@ably/pubsub-server` or `@ably/pubsub-device` to build the client. `ai`, `openai`, `@anthropic-ai/sdk`, `@ag-ui/core`, `@ag-ui/client` and `rxjs` are optional peer dependencies, each needed only by the entry point that uses it.

---

## Installation

The AI Transport SDK is available as an [npm module](https://www.npmjs.com/package/@ably/ai-transport). It is built on top of the Ably Pub/Sub SDK and uses that to establish a connection with Ably, so install it alongside the Pub/Sub package for where your code runs: `@ably/pubsub-server` for an agent on infrastructure you operate, `@ably/pubsub-device` for a client on an end user's device.

```sh
npm install @ably/ai-transport @ably/pubsub-server   # in your agent
npm install @ably/ai-transport @ably/pubsub-device   # in your client
```

For a Vercel AI SDK project, add `ai` as well:

```sh
npm install @ably/ai-transport @ably/pubsub-server ai
```

AI Transport streams a response by patching tokens onto a single Ably message, which requires the `mutableMessages` channel rule on the namespace your conversations live in. This is a one-time setup per Ably app: without it the platform rejects the writes to a stream's message and a streamed reply fails. Message streams do not work on an encrypted channel either: on a channel whose options have a `cipher`, a stream's first delta is rejected with code 40000. See [configure channel rules](https://ably.com/docs/ai-transport/getting-started/channel-rules).

---

## Usage

The following code streams a model response from a Next.js route handler onto an Ably channel, then reads it back on a client. The SDK carries the events; your application decides what to do with them and owns the conversation. `demo/minimal` in this repository is the same app in full, with the authentication endpoint.

### Agent

```typescript
import { streamText, convertToModelMessages, toUIMessageStream, type UIMessage } from 'ai';
import { openai } from '@ai-sdk/openai';
import { createRealtimeClient, type InboundMessage } from '@ably/pubsub-server';
import { vercelAdapter } from '@ably/ai-transport/vercel';

const pubsubClient = createRealtimeClient({ key: process.env.ABLY_API_KEY });

export async function POST(req: Request) {
  // The client has already published its message on the channel; the POST
  // wakes the agent with that one message. Record it in your store and
  // hydrate the conversation so far from there, never from the request body.
  // Tokens reach every client over the channel, so the response body carries
  // nothing the client reads.
  const { channelName, message } = (await req.json()) as { channelName: string; message: UIMessage };
  await recordMessage(channelName, message);
  const messages: UIMessage[] = await loadConversation(channelName);

  // You get the channel from your own client; the adapter publishes on it.
  const channel = pubsubClient.channels.get(channelName);
  const adapter = vercelAdapter(channel);

  // The reply outlives the request, so a client that reloads catches up from
  // the channel. Only a `cancel` for this turn stops it.
  const headers = { requestId: message.id };
  const stop = new AbortController();
  const onCancel = (cancel: InboundMessage) => {
    if (cancel.extras?.headers?.requestId === headers.requestId) stop.abort();
  };
  await channel.subscribe('cancel', onCancel);

  const result = streamText({
    model: openai('gpt-4o-mini'),
    messages: await convertToModelMessages(messages),
    abortSignal: stop.signal,
  });

  // Each chunk is the `data` of an Ably message. A text or tool-input
  // stream's deltas share one message: the first delta publishes it and each
  // later one is a patch that appends to its text. Every other chunk, the
  // stream's start and end included, is a publish. The pipe resolves with the serial of
  // its last publish as `lastPublishSerial`, and rejects with PipeFailed. On a
  // cancel, the AI SDK ends the stream with `abort`.
  // The headers ride on every message of the reply, so the client can tell
  // which prompt it answers. The AI SDK puts a message id on the reply's
  // `start` chunk only when it has the conversation and an id generator;
  // without one, every reply reaches the client with the same empty id.
  try {
    await adapter.pipe(
      toUIMessageStream({
        stream: result.fullStream,
        originalMessages: messages,
        generateMessageId: () => crypto.randomUUID(),
      }),
      { headers },
    );
    return new Response(null, { status: 204 });
  } catch (error) {
    // The pipe published no `finish`, so tell the clients the reply has
    // ended. Best effort: the publish may fail for the same reason the pipe did.
    try {
      await adapter.send({ type: 'abort' }, { headers });
    } catch (sendError) {
      console.error('abort publish failed', sendError);
    }
    console.error('pipe failed', error);
    return new Response(null, { status: 500 });
  } finally {
    channel.unsubscribe('cancel', onCancel);
  }
}
```

`pipe` runs unattended. `pipeEach` writes the same stream and hands each event back once it is written, with the serial of the message it landed on, so the agent can act inside the loop. The adapter reads the next event only when the loop body has finished.

```typescript
for await (const { event, serial } of adapter.pipeEach(stream, { signal })) {
  if (event.type === 'finish') await db.saveReplySerial(serial);
  heartbeat();
}
```

Like `pipe`, `pipeEach` flushes the stream's appends and repairs any that failed before it settles, however the loop ends: the source ending, the pipe failing, the signal, or a `break`, a `return` or a throw in the loop body. A stop writes no further event. A stream that was cut off keeps its full text, and the pipe sets its message `aborted`, so a client knows no more text is coming (see [Stream state](#stream-state)). Leaving the loop waits for that repair. Stopping early does not stop the source either: a `ReadableStream` is released, not cancelled, so abort the model call with the same signal if it should stop too.

Both pipes are shorthand. A stream of events is written through an event writer, which `adapter.newWriter()` gives out, and a pipe opens one, writes each event its source yields, and closes it when it stops. A pipe still reports a failure as `PipeFailed`; the writer's own codes, below, are for code that drives a writer itself. Open a writer yourself when your code is handed events one at a time and has no source to pipe: a consumer that takes events off a queue, or an SDK that calls back with each event. `write` hands an event over and returns at once, without waiting for the channel; the writer makes the writes in the order you call them.

```typescript
const writer = adapter.newWriter({ headers });
for await (const entry of queue.readFrom(offset)) {
  if (entry.type === 'event') {
    writer.write(entry.event);
    continue;
  }
  // A commit point: everything written so far is on the channel once flush resolves.
  // If a write did not reach the channel, flush rejects and nothing is committed.
  const { serial, handoff } = await writer.flush();
  await queue.commit({ offset: entry.offset, serial, handoff });
}
await writer.close();
```

`flush` makes the writes you have already called and waits until what was written is on the channel, repairing a message where a patch failed, then resolves with the serial of the message the last event landed on and a handoff naming the streams still open. The writer stays open, and a stream that was part-way through carries on. Record how far you have written once `flush` resolves. `close` does what `flush` does and then refuses later writes; it ends no stream, so a stream that was part-way through stays `streaming` for the writer that adopts the handoff. Calling `close` again settles as the first call did. `await using writer = adapter.newWriter()` closes the writer however the block is left. When a `flush` in the block has already rejected with the error that stopped the writer, that rejection is what leaves the block: the close does not throw it a second time.

An event of a type the adapter does not know throws `InvalidArgument` from its `write`. Nothing is published for it, and the writer carries on.

A failure to get a write onto the channel stops the writer, usually with one of these errors:

- The channel's own error, as it threw it, when the channel refused a write: `40160`, which is `ErrorCode.InsufficientCapability`, for a missing capability, for example.
- `StreamedMessageFinalizeFailed`: a patch failed and repairing the message failed too, so the channel is missing text. The Pub/Sub message stream's error is the `cause`.

Once the writer has stopped, the events queued behind the failed write are not written and nothing more is published. The next `flush` and `close` reject with the error, and the next `write` throws it. Open a new writer and replay from the last point you recorded. A `write` after `close` throws `StreamClosed`. `abort()` stops a writer at once, without waiting for the channel, repairing a failed patch or ending a stream; after it, `flush` and `close` reject with `OperationCancelled` and `write` throws `StreamClosed`.

To carry on in another process, such as after a restart, store the handoff with the progress you record, and give the later events to a writer that `adapter.adoptWriter(handoff)` gives out. The handoff is plain JSON. The new writer carries each open stream on in the same message: a later delta appends to it and the stream's end event ends it, so a client reads the same events, on the same serial, as if one writer had written them all, and history holds the stream as one message. The first write to an adopted stream reads its message back with the channel's `getMessage`, so its message stream carries on from the message's content. Close or abort the first writer, awaiting the close, before writing through the new one, or the two write to the same messages. A new writer given the later events without the handoff opens new messages for them, so history holds the stream as two messages. Keep one writer for a run of events and flush it where you record progress, rather than opening a writer per event: a writer joins a stream's events only while it is open. A stream stays open in its writer until its end event is written, or until a later stream under the same id opens: each adapter starts a stream afresh at its start event, so the later stream gets a message of its own even when the first was cut off before its end. The writer sets the cut-off message `aborted`.

`send` publishes one whole event, such as the user's prompt or the `abort` above, and resolves with the serial of its message. It keeps no table of streams, so it rejects a delta with `InvalidArgument`; a publish the channel refuses rejects with `InsufficientCapability` for a missing capability and `WriteFailed` otherwise, with the channel's error as `cause`.

#### Relaying a Temporal Workflow Stream

A Temporal workflow cannot publish to Ably itself, since workflow code must be deterministic. It can publish to a [Workflow Stream](https://github.com/temporalio/sdk-typescript/tree/main/contrib/workflow-streams) instead, and let the relay in `@ably/pubsub-server/temporal` put the stream's events on the channel. For a workflow that streams its model calls through [Temporal's AI SDK plugin](https://www.npmjs.com/package/@temporalio/vercel-ai-sdk), `vercelTemporalRelayAdapter()` gives the relay an adapter that writes those events as `vercelAdapter()` writes them. Register it with the relay's worker plugin:

```typescript
import { AblyRelayPlugin } from '@ably/pubsub-server/temporal';
import { vercelTemporalRelayAdapter } from '@ably/ai-transport/vercel';

new AblyRelayPlugin({ pool, adapters: { vercel: vercelTemporalRelayAdapter() } });
```

In the agent workflow, name the adapter in the route whose topics carry the events:

```typescript
import { startAblyRelay } from '@ably/pubsub-server/temporal/workflow';
import { TemporalProvider } from '@temporalio/vercel-ai-sdk/workflow';
import { WorkflowStream } from '@temporalio/workflow-streams/workflow';
import { streamText } from 'ai';

const stream = new WorkflowStream();
const relay = await startAblyRelay(stream, {
  routes: [{ topics: ['turn', 'model'], adapter: 'vercel', channel: `chat:${chatId}` }],
});
const model = new TemporalProvider({ languageModel: { streamingTopic: 'model' } }).languageModel('gpt-4o-mini');
try {
  stream.topic('turn').publish({ type: 'start', messageId });
  const result = streamText({ model, messages });
  await result.consumeStream();
  stream.topic('turn').publish({ type: 'finish', finishReason: await result.finishReason });
} finally {
  // Waits until the relay has put the reply on the channel. Call it once per run.
  await relay.complete();
}
```

The workflow calls `streamText` with a model whose `streamingTopic` is set, and the plugin's model Activity publishes each part of the model's stream to that topic as it arrives. Those parts are the model's, not `UIMessageChunk`s, and the workflow sees the call's result only once it ends, so the adapter converts each part as the relay reads it, into the chunk `toUIMessageStream` would give for it. A client reads the reply as it would from `vercelAdapter()`: with the `useChat` transport, or off the channel's messages. A model call is one step. The chunks that open and end the reply, `start` and `finish`, and the output of a tool the workflow runs, are the workflow's to publish, as objects, on a topic the same route reads, so they reach the channel in order with the model's parts.

Each relay activity attempt writes through an adapter of its own, and the relay stores that adapter's handoff with its checkpoint, so a stream that a checkpoint or a retry cuts carries on in the same message. A retried relay activity writes the events since its last checkpoint again, and a retried model Activity publishes its parts again after the failed attempt's, so a client can read some text twice. A part with no chunk here, such as a `file`, or a chunk of a type newer than this package, is reported to the relay as unsupported, which asks the relay to skip it, log it and count it. Bytes that are not a model stream part fail the route rather than being retried.

For a route whose topics carry events in [your own format](#your-own-format), register `createRelayAdapter(format)` instead. It writes each event as `createAgentAdapter` does over the same format, and reports an event of a type the format has no case for to the relay as unsupported, which asks the relay to skip it, log it and count it:

```typescript
import { AblyRelayPlugin } from '@ably/pubsub-server/temporal';
import { createRelayAdapter } from '@ably/ai-transport';

new AblyRelayPlugin({ pool, adapters: { agent: createRelayAdapter(format) } });
```

`demo/temporal` in this repository is a chat built this way, with the worker, the workflow and a `useChat` page.

### Client

The client subscribes to the channel through the Ably Pub/Sub SDK. Every message `vercelAdapter` publishes has the name `VERCEL_MESSAGE_NAME` and carries one event as its `data`, in the shape the AI SDK gave it, so any subscriber can read it. A stream of deltas is one message, and it reaches a subscriber three ways:

- A `message.create` carries the stream's first delta.
- A `message.patch` carries the text one or more later deltas appended, as operations on the message's `data`.
- A `message.update` carries the whole message so far. History holds a stream this way, and so does the first delivery after a rewind or a repair. The update that sets the state a stream ends in arrives this way too, and repeats text you have already read.

The AI SDK's reducer reads deltas, so the client needs, from each delivery, the text that is new. `createEventReader` gives it that: pass it every message the channel delivers, and it gives back the events the adapter wrote, a stream's deltas included, however the channel delivered their text. It takes the adapter's format, which each provider entry point exports: `vercelFormat`, `openaiFormat`, `anthropicFormat` and `agUiFormat`. A format holds the adapter's message name and the code that reads each delivery back into an event, so the same reader reads [your own format](#your-own-format).

```typescript
import { readUIMessageStream, type UIMessage, type UIMessageChunk } from 'ai';
import { createClient } from '@ably/pubsub-device';
import { createEventReader } from '@ably/ai-transport';
import { vercelAdapter, vercelFormat } from '@ably/ai-transport/vercel';

const pubsubClient = createClient({ authUrl: '/api/auth/token' });
const channelName = 'conversations:abc';
const channel = pubsubClient.channels.get(channelName);

// One reader for the channel. Your application's own messages on the channel
// have another name, and the reader passes over them.
const reader = createEventReader(vercelFormat);

// Nothing here assembles a message list, that is yours. Here the AI SDK's own
// reducer merges one reply: `start` opens a stream, and every chunk until
// `finish` or `abort` goes into it. `abort` ends a reply that was stopped or
// failed.
let reply: ReadableStreamDefaultController<UIMessageChunk> | undefined;
await channel.subscribe((message) => {
  const event = reader.read(message)?.event;
  if (event === undefined || event.type === 'user-message') return;
  if (event.type === 'start') {
    const stream = new ReadableStream<UIMessageChunk>({ start: (c) => (reply = c) });
    void merge(stream);
  }
  reply?.enqueue(event);
  if (event.type === 'finish' || event.type === 'abort') reply?.close();
});

async function merge(stream: ReadableStream<UIMessageChunk>) {
  for await (const message of readUIMessageStream({ stream })) render(message);
}

// Publish the turn on the channel, then wake the agent with the same message.
// Your own message comes back as an ordinary delivery under the serial send
// returns; the agent hydrates the rest of the conversation from its store.
const message: UIMessage = { id: 'm1', role: 'user', parts: [{ type: 'text', text: "what's the weather?" }] };
const { serial } = await vercelAdapter(channel).send(
  { type: 'user-message', message },
  { headers: { requestId: message.id } },
);
await fetch('/api/chat', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ channelName, message, serial }),
});

// Stop the reply early.
const stop = () => channel.publish({ name: 'cancel', extras: { headers: { requestId: message.id } } });
```

`read` returns `{ event, message }`, or `undefined` for a delivery that carries no event for you: a message under another name, a delivery it has already read of a message it holds, an update that changes nothing in the message's `data`, or a patch to a message it does not hold. `message` is the event's whole message as it stands, with its headers and all the text of its stream so far, so an application that renders text without a reducer can render `message.data` and ignore the deltas. `read` throws an `Ably.ErrorInfo` with code `MessageDecodeFailed` for a message of the adapter's it cannot read.

The reader holds the messages it has read, up to `maxHeld` (1,000 unless you set it), and lets go of the one read longest ago first. Once a stream's message says the stream has ended, the reader lets go of it and keeps nothing for it. A subscription delivers each change to a message once, so nothing more arrives for that message. If you also read history, leave out what your subscription has delivered: the reader would read a stream that has ended again as new. Use one reader for as long as you read the channel, and a new one when you read it again from the start. A reader is a convenience, not a requirement: a subscriber in another language, or an integration rule, reads `message.data` and applies each patch's operations itself.

### Stream state

A stream's message says what state the stream is in, under `message.extras.ai.streamState`. A message published whole carries no state.

| State       | Set when                                                                                                                 |
| ----------- | ------------------------------------------------------------------------------------------------------------------------ |
| `streaming` | The stream's first delta opens the message.                                                                              |
| `complete`  | The stream's end event is written. The update arrives before the end event's own message.                                |
| `aborted`   | The writer gives the stream up: a pipe stops with it open, another stream starts under its id, or it cannot be repaired. |

The adapter sets `complete` and `aborted` with one update of the message, which leaves its `data` as it is. A subscriber receives it as a `message.update` carrying the whole message, so a subscriber that reads without the event reader must not count that update's text a second time.

Only a writer sets the state. A stream stays `streaming` when its writer stops without ending it: the process dies, the writer is aborted, or it is closed and no writer adopts its handoff. Nothing on the channel then says the stream has ended, so a client that waits for it must set its own deadline. The field stands in for a Pub/Sub signal that a message has stopped growing, and will follow that signal when Pub/Sub has one.

### Catching up from a stored serial

A client can join what its database holds with the channel by rewinding the channel to the last serial it stored, the one a publish ack returned. Pass the serial as the channel's `rewind` param when you get the channel. When the channel attaches, the platform delivers every message after that serial through your subscription, then live messages, in channel order. The serial's own message is not replayed. A message that was patched arrives first as one update with its full content, which the reader above hands on as one delta with all the text so far, and the patches after it as deltas.

```typescript
const channel = pubsubClient.channels.get(
  channelName,
  stored.serial === undefined ? undefined : { params: { rewind: stored.serial } },
);
await channel.subscribe((message) => {
  /* as in the client example */
});
```

Rewind applies only when the channel attaches, so set it on the first `channels.get` for the channel, before the first subscribe. For a channel that is already attached, `channels.get` with a different `rewind` throws, and `channel.setOptions` is the call that changes it. It delivers at most 1,000 messages after the serial; patches to one message count as that message. One subscription sees every message in order, so nothing is read twice and nothing needs merging. `demo/minimal` stores the serial of each prompt and of each finished reply, and rewinds to the latest when the page loads.

The channel keeps its `rewind` param. After the channel goes DETACHED or FAILED it cannot resume, so its next attach would rewind from the old serial again and replay messages your application has already applied. An attach or update with `resumed: false` means the channel skipped messages. In either case, read your store again and rewind from the serial it returns: detach the channel, set the newer serial with `channel.setOptions({ params: { rewind } })`, and subscribe again with nothing held from before. `demo/minimal` does this from its channel state listener, and mounts a fresh chat on the newer serial.

### Tagging a turn

`send`, `pipe`, `pipeEach` and `newWriter` take `headers`, a flat map of string, number, boolean or null values that the adapter includes in `extras.headers` on every message the call, or the writer, publishes. An adapter can carry default headers as well, `vercelAdapter(channel, { headers })`. A call's headers win over the defaults.

You can read the headers from the Ably message, `message.extras.headers`. A stream's message carries them from the delta that opened it, and the patches after it carry none, so read a stream's headers from the `message` the event reader returns with each event.

### AG-UI

`agUiAdapter` carries [AG-UI](https://docs.ag-ui.com) events under the message name `AG_UI_MESSAGE_NAME`. An agent pipes its event stream, and every client reads the same events off the channel and can merge them with AG-UI's own reducer, such as an `AbstractAgent` from `@ag-ui/client`.

```typescript
import { agUiAdapter, AG_UI_MESSAGE_NAME } from '@ably/ai-transport/ag-ui';

// Agent: the runId header goes on every message of the run.
const adapter = agUiAdapter(channel);
await adapter.pipe(events, { headers: { runId } });

// Client: each message's data is an AG-UI event. A content stream's text is
// its `delta` field, read as in the client example above.
await channel.subscribe((message) => {
  if (message.name === AG_UI_MESSAGE_NAME) handle(message);
});
```

Some events travel differently on the channel:

- The adapter keeps `MESSAGES_SNAPSHOT` off the channel. A snapshot holds the whole conversation and grows past the Ably message size limit. Your application can load the conversation from its own store, and join the channel at a run boundary.
- `TEXT_MESSAGE_CONTENT`, `TOOL_CALL_ARGS` and `REASONING_MESSAGE_CONTENT` share one message per stream: the first is published whole and each later one appends its `delta` to it. History and a client that joins late read one delta event per stream, with the text joined. That event carries the other fields of the first delta, its `timestamp` and `rawEvent` included.
- Every `*_CHUNK` event is its own message. A chunk stream does not have an end event, so the adapter cannot tell where to close the stream's message. An agent that wants one message per stream in history can emit the START, CONTENT and END events.
- Every other event travels whole, `RUN_STARTED` with its `input` as your agent emits it. The adapter does not check sizes, so a large `RUN_STARTED`, `STATE_SNAPSHOT`, `ACTIVITY_SNAPSHOT`, `TOOL_CALL_RESULT` or `RUN_FINISHED` fails its publish, and `pipe` rejects.

AG-UI's reducer rejects a stream that does not start with `RUN_STARTED`, and its state deltas patch the state the client already holds. So a client must join at a run boundary, with its messages and state loaded from your store. Your agent should pipe one run at a time to a channel.

### AG-UI agent

`@ably/ai-transport/ag-ui/client` ships `AblyAgent`, an AG-UI `HttpAgent` whose runs arrive over the thread's Ably channel. `runAgent()` posts the run's `RunAgentInput` to your backend as `HttpAgent` does, and reads the run's events from the channel rather than from the response. AG-UI's own reducer builds the agent's messages, so the agent works wherever an `HttpAgent` does. The [AG-UI guide](https://ably.com/docs/ai-transport/frameworks/ag-ui) shows how to restore a thread, stop your agent and join a run in progress.

```typescript
import { AblyAgent } from '@ably/ai-transport/ag-ui/client';
import { createClient } from '@ably/pubsub-device';

const client = createClient({ authUrl: '/api/ably-token' });
const agent = new AblyAgent({
  url: '/api/agent',
  threadId,
  // The thread's channel, the one your backend pipes the thread's runs onto.
  channel: client.channels.get(`ai:${threadId}`),
});
```

The agent reads every run from the channel it's created with, so create an agent for each thread. Each run attaches the thread's channel if it isn't attached yet, and leaves it attached when the run ends. Detach it yourself when you're done with the thread, for example when the tab stops showing it.

Your backend pipes each run's AG-UI events onto the thread's channel with `agUiAdapter`. Nothing on the wire beyond AG-UI's events says which run an event belongs to, so the backend publishes a thread's runs one at a time, publishes `RUN_STARTED` with the input's `runId`, ends every run with `RUN_FINISHED` or `RUN_ERROR`, and refuses an input it can't run with a status outside 2xx. It can answer the POST at once and run the agent past the response, so a run goes on when the tab that sent it reloads.

`abortRun()` aborts the run's request, as `HttpAgent`'s does, and ends the run in this tab with `RUN_ERROR` and the code `abort`. An agent that runs past the request goes on, and other tabs read on to the run's end. Pass `logger` to see what the agent logs, such as a run whose request failed.

`AblyAgent` is a class, as AG-UI's own agents are, so you can extend it. `connectAgent()` reads nothing, as `HttpAgent`'s does, until your subclass overrides `connect()`: it then applies the events `connect()` returns. A subclass reads the thread's channel as `this.channel`.

A page that loads scripts rather than building them gets the agent from Ably's CDN: each release publishes `ably-ai-transport-ag-ui-client.umd.cjs`, which sets the global `AblyAiTransportAGUIClient` to `AblyAgent`, `ErrorCode`, `errorInfoIs` and the logger. The bundle carries `@ag-ui/client` and `rxjs`. Load the Pub/Sub SDK's CDN bundle first: the agent reads the `AblyPubSub` global, so the errors it throws are that bundle's `ErrorInfo`.

### Anthropic

`anthropicAdapter` carries the stream events of the [Messages API](https://platform.claude.com/docs/en/build-with-claude/streaming), as `@anthropic-ai/sdk` yields them. An agent pipes `client.messages.stream()`, and every client reads the same events off the channel, under the message name `ANTHROPIC_MESSAGE_NAME`, and can merge them with the SDK's own reducer, `MessageStream.fromReadableStream`. A client starts a turn, or answers a tool call with `tool_result` blocks, by sending the adapter's own `input` event, which carries `MessageParam`s.

```typescript
import Anthropic from '@anthropic-ai/sdk';
import { anthropicAdapter } from '@ably/ai-transport/anthropic';

const adapter = anthropicAdapter(channel);

// Client: the user's message, or the results of the tools the last turn called.
await adapter.send({ type: 'input', messages: [{ role: 'user', content: 'What is the weather in London?' }] });

// Agent: pipe the stream as the SDK returns it, then keep the reply for the next turn.
const stream = claude.messages.stream({ model, max_tokens, messages }); // claude = new Anthropic()
try {
  await adapter.pipe(stream);
  const reply = await stream.finalMessage();
  messages.push({ role: 'assistant', content: reply.content });
} catch (error) {
  // The reply failed, and nothing the pipe wrote says so. Publish an error so
  // that every client ends the reply. The publish may fail for the same reason
  // the pipe did, so it is best effort.
  const apiError = error instanceof Anthropic.APIError ? error : undefined;
  try {
    await adapter.send({
      type: 'error',
      error: {
        type: apiError?.type ?? 'api_error',
        message: apiError?.apiMessage ?? (error instanceof Error ? error.message : String(error)),
      },
      request_id: apiError?.requestID ?? null,
    });
  } catch (sendError) {
    console.error('error publish failed', sendError);
  }
}
```

A client reads each message's event, as in the client example above, and merges each reply with the SDK's own reducer, which folds one message at a time: `message_start` opens a `MessageStream.fromReadableStream`, and every event until `message_stop` goes into it, as the newline-delimited JSON the SDK's `toReadableStream()` writes. `MessageStream` ignores an error event that is written into its stream, so the reply would never fail. Instead, when an `error` arrives, the client calls `error()` on the stream's controller, and this makes the `MessageStream` fail.

```typescript
import { MessageStream } from '@anthropic-ai/sdk/lib/MessageStream';

const encoder = new TextEncoder();
let reply: ReadableStreamDefaultController<Uint8Array> | undefined;
await channel.subscribe((message) => {
  // As `eventOf` in the client example, for ANTHROPIC_MESSAGE_NAME. A block's
  // text is `delta.text`, `delta.thinking` or `delta.partial_json`.
  const event = eventOf(message);
  if (event === undefined || event.type === 'input') return;
  if (event.type === 'error') {
    reply?.error(new Error(event.error.message));
    reply = undefined;
    return;
  }
  if (event.type === 'message_start') {
    const stream = new ReadableStream<Uint8Array>({ start: (c) => (reply = c) });
    MessageStream.fromReadableStream(stream)
      .on('streamEvent', (_event, message) => render(message))
      .on('error', (error) => console.error(error));
  }
  reply?.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
  if (event.type === 'message_stop') {
    reply?.close();
    reply = undefined;
  }
});
```

The adapter carries text, extended thinking, tool use, server tools and citations. Some events change on the channel:

- A block's text, thinking or tool input deltas share one message per content block: the first `content_block_delta` is published whole and each later one appends to its text. History reads one delta event per block, with the text joined. A client that catches up while a block is still streaming reads one delta with the text so far, then the deltas after it.
- A `signature_delta` and a `citations_delta` are each their own message, since the SDK's reducer sets a signature and collects citations rather than joining text. A citation does not keep its place among the text deltas around it, and the SDK's reducer adds it to its block either way.
- `message_start` travels with `message.content` empty. The SDK's stream keeps building that message, so by the time the adapter writes it, the message can hold content that the adapter sends as its own events. Its other fields travel as they are, so `stop_reason` and `usage` can already hold their final values. The `message_delta` that follows sets them again, so the SDK's reducer builds the same message.
- A block that does not stream, such as `redacted_thinking` or a server tool's result, travels whole in its `content_block_start`. The adapter does not check sizes, so a block larger than the Ably message size limit fails its publish, and `pipe` rejects.
- `error` is the Messages API's own error event, `ErrorResponse` in the SDK's types, and travels whole. The SDK does not yield this event: it throws an `APIError` instead. So the agent builds the `error` event itself and writes it.

Pass the stream to `pipe` without awaiting anything in between: `MessageStream` starts its request when it is created and only queues events for a reader once one is attached. A stream that fails part-way, for example with an `overloaded_error` or a dropped connection, can make `pipe` reject, or can make it resolve as if the reply had finished. In both cases `finalMessage()` rejects, so the agent catches the failure and publishes `error`. Without this `error`, the reply's `MessageStream` never ends or fails on any client, including a client that reads the reply from history.

The adapter does not support the beta stream (`client.beta.messages.stream()`) or the Claude Agent SDK.

### Your own format

`createAgentAdapter` builds an adapter for a format of your own, the way each provider's factory builds its own. Give it the name your messages go under and a `write` function: a `switch` over the event's `type` that makes one write for each event and returns it. A format a client reads with `createEventReader` also has a `read` function, which turns each delivery of one of its messages back into an event.

```typescript
import { createAgentAdapter, createEventReader, type EventFormat } from '@ably/ai-transport';

const format = {
  name: 'my-format',
  write: (out, event) => {
    switch (event.type) {
      case 'text-start':
        return out.publish(event, { starts: event.id });
      case 'text-delta':
        return out.patch(event.id, event, [{ op: 'append', path: '/delta', data: event.delta }]);
      case 'text-end':
        return out.publish(event, { ends: event.id });
      case 'note':
        return out.publish(event);
      case 'heartbeat':
        return out.skip(event.type);
      default:
        return undefined;
    }
  },
  read: ({ message, operations }) => {
    const event = message.data as MyEvent;
    // The first delivery of a message is one `set` of the whole of its data.
    if (event.type !== 'text-delta' || operations.some((op) => op.path === undefined)) return event;
    // A later delivery of a stream's message: the delta is the text it appended.
    const appends = operations.filter((op) => op.op === 'append' && op.path === '/delta');
    return appends.length > 0 ? { ...event, delta: appends.map((op) => op.data).join('') } : undefined;
  },
} satisfies EventFormat<MyEvent>;

const adapter = createAgentAdapter(channel, format); // on the agent
const reader = createEventReader(format); // in the client
```

- `publish(event)` puts the event on the channel whole, as a message's `data`. `{ ephemeral: true }` delivers it without storing it.
- `patch(key, event, operations)` writes a delta of the stream under `key`. The stream's first delta is published as a message of its own, and each later one is sent as a [patch](https://ably.com/docs/messages/updates-deletes#patch) to that message through a Pub/Sub message stream, with your `operations` as they are: an `append` of the delta's text at a `path`, a JSON Pointer into the message's `data`, and a `set` or a `remove` for any other field the delta changes.
- `{ starts: key }` on the event that starts a stream begins it afresh, so a stream cut off before its end does not take the next one's deltas. `{ ends: key }` on the event that ends a stream closes its message stream before the event is published.
- `skip(type)` keeps the event off the channel.
- Returning `undefined` refuses an event of a type the format has no case for: `send` and a pipe reject with `InvalidArgument`, and a writer's `write` throws it.

Each case returns the write without awaiting it, so the writes are made in the order of the calls. The adapter has the operations every provider's adapter has: `send`, `pipe`, `pipeEach`, `newWriter` and `adoptWriter`. Give your messages a name of their own, so that two formats can share a channel.

A client reads the events back with `createEventReader(format)`, as in [Client](#client). The reader follows each message and calls `read` for each delivery of it with two things: `message`, the message as it now stands, and `operations`, the patch operations on its `data` that brought it there. The operations depend on how the channel delivered the message:

- The first delivery of a message, a `message.create` or a whole `message.update`, is one `set` with no `path`, whose `data` is the whole of the message's `data`.
- A `message.patch` to a message the reader holds is the patch's own operations.
- A `message.update` to a message the reader holds is operations the reader works out by comparing the two: a string that grew is an `append` of the added text, and any other change is a `set` or a `remove`.

`read` returns the same events however the channel delivers a message when it follows two rules. It takes a delta's text as every `append` at the delta's path, joined in order, since one patch can hold several deltas. It takes every other field from `message.data`, never from an operation. A path that `read` takes as a delta must only ever be appended to by `write`. `read` returns `undefined` for a delivery that carries no event, and the reader hands on nothing for it. `read` is optional: a format that is only written, with no client that uses an event reader, needs none.

### React

The SDK has no React entry point. Mount `<PubSubClientProvider>` and `<ChannelProvider>` from `@ably/pubsub-device/react`, passing the `rewind` param in the provider's `options` when you catch up from a stored serial, then get the channel from the client, subscribe in an effect and attach the channel, as `demo/minimal/src/app/page.tsx` and `chat.tsx` do. `<ChannelProvider>` turns off ably-pubsub-js's attach on subscribe, so the application attaches the channel itself with `channel.attach()`. Subscribe first, so the messages a rewind delivers on attach reach the listener. Create the map of held messages inside the effect, one per run: an effect can run again, under Fast Refresh for example, and messages kept across runs would hide text the new run has not rendered.

### useChat

`@ably/ai-transport/vercel` also ships a `ChatTransport` for the AI SDK's `useChat`. It posts each turn to your backend as `useChat` describes it, and reads the reply off the conversation's channel rather than the response body. A reply therefore outlives the request: a tab that reloads, or opens mid-reply, rejoins it. The [Vercel AI SDK UI guide](https://ably.com/docs/ai-transport/frameworks/vercel-ai-sdk-ui) covers it in full.

```tsx
import { useChat } from '@ai-sdk/react';
import { usePubSubClient } from '@ably/pubsub-device/react';
import { createChatTransport } from '@ably/ai-transport/vercel';
import { useEffect, useMemo } from 'react';

// Inside a <PubSubClientProvider> from @ably/pubsub-device/react.
function Chat({ channelName }: { channelName: string }) {
  const channel = usePubSubClient().channels.get(channelName);
  // One transport per conversation, kept across renders.
  const transport = useMemo(() => createChatTransport({ channel }), [channel]);
  // useChat never closes a transport, so close it with the conversation.
  useEffect(() => () => transport.close(), [transport]);

  const { messages, status, stop } = useChat({ id: channelName, transport, resume: true });
  // stop() ends the reply in this tab. Tell the agent from the Stop button,
  // however yours listens: here, a cancel it is subscribed to on the channel.
  const onStopClick = () => {
    void channel.publish({ name: 'cancel', data: {} });
    void stop();
  };
  // Render the messages as with any useChat transport.
  return (
    <>
      <p>{messages.length} messages</p>
      {(status === 'submitted' || status === 'streaming') && <button onClick={onStopClick}>Stop</button>}
    </>
  );
}
```

The transport subscribes to the channel on its first call and attaches it if nothing has, then reads history back to the running turn from where the channel attached. So leave the first attach to the transport, and give it a channel with no `rewind` param, since the messages a rewind replays are in that history too. `close()` detaches the channel only when the transport's read attached it.

`POST /api/chat` receives `{ chatId, trigger, messageId, messages }`, plus any `body` in the request options of the call that sends the turn: `sendMessage`, `regenerate`, or `addToolOutput` and `addToolApprovalResponse` when `sendAutomaticallyWhen` sends it. The AI SDK's own transport sends `id` where this one sends `chatId`. The transport reads only the response's status, and on a failure the start of its body, for the error. The reply goes over the channel, so the backend can answer at once and run the agent past the response, for example in Next.js `after()`. A reply then goes on when the tab that asked for it reloads or closes, and stops only when the agent is told to: `useChat` aborts its reply on unmount too, so send the cancel from the Stop button, not from cleanup code. Turns on a channel run one at a time: the transport cannot tell one turn's chunks from another's, so the backend starts a turn only once the previous one has published its end.

The agent pipes `toUIMessageStream` onto the chat's channel with `vercelAdapter`, as in the agent example above. That opens each turn with a `start` chunk and ends it with `finish`, or with `abort` when the model call is aborted, as when the agent hears the cancel the Stop button publishes. When the model fails it writes `error`, sometimes followed by `finish`, and the reply ends at the `error`. On any other exit the agent publishes `abort` or `error` itself, and an agent that fails before it streams anything publishes `error`. If the agent dies before it can, whatever runs it, such as a workflow, publishes `error` for it, which ends the reply even if the agent died before its `start`. Without a terminal chunk the turn looks like it is still running, and every tab showing it stays `streaming` until Stop. A turn has one `start` and one end: when merging several UI message streams into one turn, pass `sendStart: false` to every stream but the first and `sendFinish: false` to every stream but the last. A reply carries only what is written from `start` to the end, so write any data part that updates after the model finishes before the turn's `finish`: merge the model's stream with `sendFinish: false` and write `finish` last. Pass `logger` to see what the transport logs, such as a turn whose request failed.

Some of what the transport relies on arrived in patch releases of `ai` and `@ai-sdk/react`; `createChatTransport`'s documentation lists them.

A page that loads scripts rather than building them gets the transport from Ably's CDN: each release publishes `ably-ai-transport-vercel.umd.cjs`, which sets the global `AblyAiTransportVercel` to `createChatTransport`, `ErrorCode`, `errorInfoIs` and the logger. Load the Pub/Sub SDK's CDN bundle first: the transport reads the `AblyPubSub` global, so the errors it throws are that bundle's `ErrorInfo`.

---

## Contribute

Read the [CONTRIBUTING.md](./CONTRIBUTING.md) guidelines to contribute to Ably, or [open an issue](https://github.com/ably/ably-ai-transport-js/issues) to share feedback or request a feature.

---

## Releases

The [CHANGELOG.md](./CHANGELOG.md) contains details of the latest releases for this SDK. You can also view all Ably releases on [changelog.ably.com](https://changelog.ably.com).

---

## Support, feedback, and troubleshooting

For help or technical support, visit Ably's [support page](https://ably.com/support) or [GitHub Issues](https://github.com/ably/ably-ai-transport-js/issues) for community-reported bugs and discussions.

[Troubleshooting AI Transport](https://ably.com/docs/ai-transport/troubleshooting) covers the failures teams hit most often, with the error codes to match.
