# Source architecture

Each part's contract is in its module doc comment or the JSDoc of what it exports. This file covers what applies across modules.

## Layers

- `src/core/` is provider-agnostic. It never imports a provider directory or provider SDK, and never refers to a provider's event types.
- A provider directory depends on `src/core/` and its own SDK, and never on another provider.
- In the core and in each provider, `agent/` writes the channel and `client/` reads it. Neither imports the other, so a backend never loads a client's framework and a browser bundle never carries an adapter.
- What both sides are built on sits beside them and imports neither: the core's `format.ts`, `format-read.ts` and `stream-state.ts`, and a provider's `events.ts`, `write.ts`, `read.ts` and `format.ts`. A module there that imported a side would carry that side to the other.
- A provider's agent adapter imports its `events.ts` and `write.ts`, and its client adapter its `events.ts` and `read.ts`. Only the entry point imports the provider's `format.ts`: it names both switches, so a side that imported it would ship the other's.
- A new provider gets a new entry point. So does a client adapter that loads its framework at runtime, so that backends importing the agent adapter never load the framework.

## Boundaries

- An agent adapter owns which message each event goes in. An event writer owns the table of its open streams and stopping on a failed write. The Pub/Sub SDK owns a message stream: its patches, their order and their repair. Do not rebuild one side's work on the other.
- A message's `data` is the provider's event, so a subscriber can read the channel with its Pub/Sub client alone. The event reader is the one reader of it: the application gives it the messages its subscription delivers, and the client adapters do the same for their frameworks. It has no account of any provider's events. It follows each message and gives the format's `read` the message as it stands and the patch operations that brought it there: a patch's own, or ones it derives for a whole update. A provider's events are mapped in two places only, its `write` and its `read`.
- There is no message assembly anywhere: no reducer, merge or projection. The application folds events with the provider's own reducer (`demo/minimal/src/app/chat.tsx`). Client adapters group events into replies for their framework, but they build nothing.
- The application owns the channel. The SDK never resolves, configures or holds one. Only client adapters attach the channel they are given.
- An adapter holds one provider's events and one channel, and nothing to close. Each event writer, and each pipe, has a table of open streams of its own, which ends with it. What must outlive a writer, the streams it left open, travels in its handoff as plain JSON. `send` has no table, so it refuses a delta.

## Agent adapters

- Each provider's adapter is written by hand: a `switch` over the event's `type` that makes one call on the writes it is handed per event. There is no table of event types, so what a provider writes is read off one function. The core builds the adapter's operations around that function, the same for every provider, and for an application's own format through the public `createAgentAdapter` and `createRelayAdapter`.
- Every event type has a case. An event travels whole, appends to its stream's message, or is skipped on purpose. The `default` branch is checked `satisfies never`, so a type the provider's SDK adds fails the build until it has a case. At runtime it returns nothing, which each operation reports its own way: `send` and a pipe reject, and a writer's `write` throws at the call.
- A stream's start and end events are publishes of their own. Only deltas append, and the first delta opens the message. A start event names the key it starts, which forgets a stream still open under that key: providers reuse ids across responses, and a stream cut off before its end would otherwise take the next one's deltas. An end event names the key it ends.
- The message `data` is the provider's event as it is. An adapter changes an event only to keep content that travels in other events from going on the channel a second time, and says so on its factory.
- An adapter writes nothing under `extras` but the caller's `headers`, the ephemeral flag, and the state of a stream's message under `ai.streamState`. The state stands in for a Pub/Sub field that says a message has stopped growing, so nothing else goes under `ai`.
- A provider's `switch` writes to the writes it is handed and never reads a header. The adapter lays a call's headers over its own before it opens the message streams, so every provider follows one rule.
- A provider's `write` and its `read` are modules of their own, `write.ts` and `read.ts`, side by side because they must name the same paths. `read` is the inverse of `write`: a `switch` that names each delta type and the path its `write` appends at. It takes a delta's text from the `append`s at that path and every other field from the message's `data`, and returns an event of a type it does not know as it is, since a subscriber can be older than the agent. The provider's `format.ts` ties the name, the `write` and the `read` together, and the entry point exports it. A provider's `agent/adapter.ts` is its factory alone.
- A writer's `write` returns nothing and must refuse an unknown type before it returns, so a provider's `switch` is not async: it returns the write it made, and the message streams make the writes in call order. A relay adapter's `write` shares the `switch` on the same terms.
