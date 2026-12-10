# Source architecture

Each part's contract is in the JSDoc of what it exports. This file covers what applies across modules.

## Layers

- `src/core/` is provider-agnostic. It never imports a provider directory or provider SDK, and never refers to a provider's wire types.
- A provider directory depends on `src/core/` and its own SDK, and never on another provider.
- A new codec gets a new entry point. So does a client adapter that loads its framework at runtime, so that backends importing the codec never load the framework.

## Boundaries

- The codec owns the wire format and holds no state. The agent adapter owns writing (key table, appends, repair). The decoder owns reading (per-serial state, filtering out messages that are not the codec's).
- There is no message assembly anywhere: no reducer, merge or projection. The application folds deliveries with the provider's own reducer (`demo/minimal/src/app/chat.tsx`). Do not put a projection in the decoder; avoiding that is the purpose of this design. Client adapters group deliveries into replies for their framework, but they build nothing.
- The application owns the channel. The SDK never resolves, configures or holds one. Only client adapters attach the channel they are given.
- There is one way to write a stream: a new one is a loop over an event writer, never a second copy of its write step.

## Codec rows

- Every event type has a row. Returning `undefined` keeps an event off the wire on purpose. A type with no row throws at encode.
- Openers and closers are plain publishes. Deltas append, and the first delta opens the message (`core/adapter/pipe-writer.ts` explains why). Never use `publish:` on an opener or `append:` on a closer. Use `publish:` under a key only for a message that a later `update` replaces.
- A stream's opener sets `starts:` to its key, which forgets any stream still live under that key, so the deltas after it open a new message. Providers reuse ids across responses, and a writer can outlive a response (`core/adapter/pipe-writer.ts`).
- A row never touches `extras`, and writes `headers` only to expose a field to Ably's server-side filtering. A hand-written codec writes the codec's `name` and `id` on every message itself.

## Direction

Streaming patches in the Pub/Sub SDK are meant to replace the codec, its sink, the key table, the stream markers and the decoder core's stream tracking. The event writer, the pipe drivers and the adapter's surface stay. Nothing among them may read a codec's stream keys or markers except through the sink.
