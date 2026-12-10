# Source architecture

Each part's contract is in its module doc comment. This file holds what spans modules.

## Layers

- `src/core/` is provider-agnostic: it never imports a provider directory or provider SDK, nor names a provider's wire types.
- A provider directory depends on `src/core/` and its own SDK, never on another provider.
- A new codec gets a new entry point. So does a client adapter that loads its framework at runtime, so that backends importing the codec never load the framework.

## Boundaries

- **The codec owns the wire format and holds no state.** The agent adapter owns writing (key table, appends, repair); the decoder owns reading (per-serial state, filtering others' messages).
- **No message assembly anywhere**: no reducer, merge or projection. The application folds deliveries with the provider's own reducer (`demo/minimal/src/app/chat.tsx`). Putting a projection in the decoder is the mistake this design exists to prevent. Client adapters group deliveries into replies for their framework and still build nothing.
- **The application owns the channel.** The SDK never resolves, configures or holds one; only client adapters attach the channel they are given.
- **One way to write a stream**: a new one is a loop over an event writer, never a second copy of its write step.

## Codec rows

- Every event type has a row. Returning `undefined` keeps an event off the wire on purpose; a type with no row throws at encode.
- Openers and closers are plain publishes; deltas append, and the first delta opens the message (`core/adapter/pipe-writer.ts` explains why). Never `publish:` on an opener or `append:` on a closer. `publish:` under a key is for a message a later `update` replaces.
- A stream's opener names its key with `starts:`, which forgets a stream still live under that key, so the deltas after it open a message of their own. Providers reuse ids across responses, and a writer can outlive a response (`core/adapter/pipe-writer.ts`).
- A row never touches `extras`, and writes `headers` only to expose a field to Ably's server-side filtering. A hand-written codec writes the codec's `name` and `id` on every message itself.

## Direction

Streaming patches in the Pub/Sub SDK are to replace the codec, its sink, the key table, the stream markers and the decoder core's stream tracking. The event writer, the pipe drivers and the adapter's surface stay, so nothing among them may read a codec's stream keys or markers except through the sink.
