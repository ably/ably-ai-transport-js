# Vercel AI SDK

- **Both majors.** The `ai` peer range is `^6 || ^7` and CI tests both (`test-ai-peer-range`). Source compiles and behaves the same on either.
- **Patch-level behaviour.** Some of what the `useChat` transport relies on arrived in patch releases. The factory's TSDoc names each such release, and the `ai` dev dependency stays at or past the newest one named.
- **Cross-major chunk types.** Chunk types only some supported releases have are declared structurally in `VercelCrossMajorChunk`, so the row table covers every release. Never compare a chunk type to a literal in a `switch` or `if` against the SDK's union (`TS2678` on a major that lacks it): narrow structurally or add a row. When the SDK adds a chunk type, encode throws; add it to `VercelCrossMajorChunk` with a row.
- **`data-*` parts** narrow by prefix through the wildcard row, never by casting to a hand-written shape. `data-*` chunks require `data` (use `data: undefined`).
- **`providerMetadata`** is typed `AI.ProviderMetadata`, whose underlying type differs per major.
- **`tool-input-available`** can arrive without `tool-input-start`, so its row publishes and ends the key; it never appends.
- Dual support covers only this package's own use of `ai`. Anything built on it (an example, an application) pins one major.
