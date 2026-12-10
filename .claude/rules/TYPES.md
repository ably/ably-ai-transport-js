# Type safety

## No type erosion

- **No `any`** in source code. If a dependency types something as `any` (e.g. `Ably.Message.extras`), add runtime checks and cast to the narrowest known type with a `// CAST:` comment.
- **No `as` casts** unless strictly necessary. Valid reasons: trust boundaries (wire data from `JSON.parse`), Ably SDK `any` types after runtime guards, TypeScript limitations (such as template literal narrowing). Every `as` cast must have a comment explaining why.
- **No `unknown`** where a concrete type is available. Use the actual return type from SDK methods (e.g. `Promise<Ably.ChannelStateChange | null>` not `Promise<unknown>`). Exception: a promise awaited purely as a synchronisation barrier (its resolved value is never read, only its settling is awaited for ordering) may be typed `Promise<unknown>`, where the declaration makes plain that the value is discarded: by its name, or in the JSDoc of an exported symbol.
- **No `!` non-null assertions.** Use explicit narrowing (destructure into a local variable, add a runtime guard, or restructure to avoid the need).
- **No `@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`** in source code, ever. An `eslint-disable-next-line` is allowed only with a trailing `-- reason` comment saying why the rule is wrong here, and only for the narrowest rule and line; a bare disable, or one covering a block, is not.
- Narrow a union structurally (by a discriminant, a prefix, or the dependency's own type guard), never by casting to a hand-written shape like `as { id?; data? }`.

## Import types from dependencies, don't redefine them

- **Use real SDK types from peer dependencies**, not custom redefinitions. Import `Ably.Message` from `@ably/pubsub-core` and `AI.UIMessageChunk` from `ai`. This ensures compile-time breakage when peer SDK types change.
- When a provider SDK exports an interface (e.g. `AI.FinishReason`, `AI.ProviderMetadata`), import and extend it; don't redefine it. How to import it is under Conventions in `AGENTS.md`.
- Prefer structural interfaces the SDK types already satisfy over wrapping them: an interface that `Ably.RealtimeChannel` satisfies directly needs no adapter.
- For wire data crossing a trust boundary (`JSON.parse` of channel payloads), define a typed interface and validate with runtime guards rather than using untyped destructuring.
