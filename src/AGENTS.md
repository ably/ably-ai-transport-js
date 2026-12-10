# Source architecture

Each part's contract is in its module doc comment or the JSDoc of what it exports. This file covers what applies across modules.

## Layers

- `src/core/` is provider-agnostic. It never imports a provider directory or provider SDK, and never refers to a provider's event types.
- A provider directory depends on `src/core/` and its own SDK, and never on another provider.
- In the core and in each provider, `agent/` writes the channel and `client/` reads it. Neither imports the other, so a backend never loads a client's framework and a browser bundle never carries an adapter.
- A new provider gets a new entry point. So does a client adapter that loads its framework at runtime, so that backends importing the agent adapter never load the framework.

## Boundaries

- An agent adapter owns which message each event goes in, the table of its open streams, and stopping on a failed write. The Pub/Sub SDK owns a message stream: its patches, their order and their repair. Do not rebuild one side's work on the other.
- Nothing reads the channel for the application: there is no decoder. A message's `data` is the provider's event, so the application reads it with its Pub/Sub client and applies patches with the Pub/Sub SDK. Only a client adapter reads the channel, for its framework.
- There is no message assembly anywhere: no reducer, merge or projection. The application folds events with the provider's own reducer (`demo/minimal/src/app/chat.tsx`). Client adapters group events into replies for their framework, but they build nothing.
- The application owns the channel. The SDK never resolves, configures or holds one. Only client adapters attach the channel they are given.
- An adapter writes one stream of events and is created for each. What must outlive it, the streams it left open, travels in its handoff as plain JSON.

## Agent adapters

- Each provider's adapter is written by hand: a `switch` over the event's `type` that makes one call on the message streams per event. There is no generic factory and no table of event types, so what a provider writes is read off one function.
- Every event type has a case. An event travels whole, appends to its stream's message, or is skipped on purpose. The `default` branch is checked `satisfies never`, so a type the provider's SDK adds fails the build until it has a case, and at runtime an unknown type rejects.
- A stream's start and end events are publishes of their own. Only deltas append, and the first delta opens the message. A start event names the key it starts, which forgets a stream still open under that key: providers reuse ids across responses, and a stream cut off before its end would otherwise take the next one's deltas. An end event names the key it ends.
- The message `data` is the provider's event as it is. An adapter changes an event only to keep content that travels in other events from going on the channel a second time, and says so on its factory.
- An adapter writes nothing under `extras` but the caller's `headers` and the ephemeral flag.
- `write` is async, and makes its writes in call order whether or not the caller awaits each one. A relay adapter's `write` must refuse an unknown type before it returns, so it cannot be async. It shares the provider's `switch` as a function that returns nothing for a type it does not know, which each `write` then reports its own way.
