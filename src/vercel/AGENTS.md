# Vercel AI SDK

- The `ai` peer range is `^6 || ^7`, and CI tests both (`test-ai-peer-range`). Source compiles and behaves the same on either.
- The `useChat` transport relies on some behaviour that arrived in patch releases. The factory's TSDoc lists each such release. Keep the `ai` dev dependency at or past the newest one listed.
- Some chunk types exist only in some supported releases. They are declared structurally in `VercelCrossMajorChunk`, so `VercelEvent` has every type on every release. Compare a chunk type to a literal only against `VercelEvent`: against the SDK's own union it gives `TS2678` on a major that lacks the type. When the SDK adds a chunk type, the adapter's `switch` fails the build. Add a case, and add the type to `VercelCrossMajorChunk` when only some supported releases have it.
- The agent adapter and the Temporal relay adapter write a chunk through one function, so a chunk type's case is written once and serves both.
- `data-*` parts narrow by prefix. Never cast to a hand-written shape. `data-*` chunks require `data` (use `data: undefined`).
- `providerMetadata` is typed `AI.ProviderMetadata`. Its underlying type differs per major.
- `tool-input-available` can arrive without `tool-input-start`, so it is a publish that ends its key. It never appends.
- Dual support covers only this package's own use of `ai`. Anything built on it (an example, an application) pins one major.
