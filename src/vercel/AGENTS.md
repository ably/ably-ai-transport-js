# Vercel AI SDK

- The `ai` peer range is `^6 || ^7`, and CI tests both (`test-ai-peer-range`). Source compiles and behaves the same on either.
- The `useChat` transport relies on some behaviour that arrived in patch releases. The factory's TSDoc lists each such release. Keep the `ai` dev dependency at or past the newest one listed.
- Some chunk types exist only in some supported releases. They are declared structurally in `VercelCrossMajorChunk`, so the row table covers every release. Never compare a chunk type to a literal in a `switch` or `if` against the SDK's union, because that gives `TS2678` on a major that lacks the type. Narrow structurally or add a row instead. When the SDK adds a chunk type, encode throws. Add the type to `VercelCrossMajorChunk` with a row.
- `data-*` parts narrow by prefix through the wildcard row. Never cast to a hand-written shape. `data-*` chunks require `data` (use `data: undefined`).
- `providerMetadata` is typed `AI.ProviderMetadata`. Its underlying type differs per major.
- `tool-input-available` can arrive without `tool-input-start`, so its row publishes and ends the key. It never appends.
- Dual support covers only this package's own use of `ai`. Anything built on it (an example, an application) pins one major.
