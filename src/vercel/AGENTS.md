# Vercel AI SDK

## Supported majors

The `ai` peer range is `^6 || ^7`, and CI typechecks and tests against both
(`test-ai-peer-range` in `.github/workflows/dev.yml`). Source must compile and
behave correctly on either major.

**Where the AI SDK runs this package's code, behaviour can depend on a patch
release.** `AbstractChat` drives the `useChat` transport, and some of what the
transport relies on arrived in patch releases within each major. The peer
range still names majors. The factory's TSDoc names the release each such
behaviour needs and what an older release does without it, and the `ai` dev
dependency's floor sits at or past the newest `ai` release named there, so the
tests exercise those behaviours. `@ai-sdk/react` is not a dependency: the
suite that drives `AbstractChat` stands in for `useChat`. A test of a
behaviour that some supported releases lack detects it at runtime and skips,
and a parameter type that gained a member within the range is widened
structurally.

**The codec's union is the SDK's `UIMessageChunk` plus the chunk types some
supported releases lack.** `VercelCrossMajorChunk` in
`src/vercel/codec/events.ts` declares those members structurally (the three
v7 adds, and `reset-step` and `steering-message`, added within v7), so the row table in
`src/vercel/codec/index.ts` has one row per member on every supported release.
On a release that has a member the declaration coincides with the SDK's own;
on one that does not, it is a member nothing produces. Never name a chunk type
in a `switch` or an `if` against the SDK's union: comparing to a literal the
installed major lacks is a compile error (`TS2678`). Narrow structurally, or
give the type a row.

**Exhaustiveness comes from the row table's type, and its runtime guard is
the throw.** `EventRows<E, K>` is keyed by the union `typeOf` returns, so a
member with no row is a compile error, and the `data-*` wildcard row covers the
`` `data-${string}` `` template member. At runtime an event whose type has no
row throws `InvalidArgument` at encode, which is what happens when the AI SDK
adds a chunk type after the codec was written: a consumer whose `ai` resolves
newer than the SDK's lockfile sees the new member in the union, and the pipe
fails loudly on the first one rather than dropping it. When that happens, add
the member to `VercelCrossMajorChunk` and give it a row.

**`ai` is a types-only import in `src/`.** Every import is type-only:
`import type * as AI from 'ai'`, or a named type where a heritage clause needs
one (see TYPES.md), so the published bundle carries no `ai` code and no value
has to exist under the same name in both majors. Assembling chunks
into messages is not this package's job: a consumer folds the decoded chunks
with the SDK's own reducer (`readUIMessageStream`).

## Cross-major gotchas

- `AI.UIMessageChunk`'s `data-${string}` variant requires the `data` field (use
  `data: undefined` if no payload).
- `providerMetadata` is `AI.ProviderMetadata`, not
  `Record<string, Record<string, unknown>>`. Always reference the exported alias:
  it resolves to a different underlying `SharedV*ProviderMetadata` per major.
- `streamText()` has no `maxSteps`; multi-step tool use is automatic.
- `tool-input-available` can arrive with no `tool-input-start` before it: the
  SDK emits it straight from a `tool-call` when a provider does not stream tool
  input. Its row is therefore a publish that ends the key, never an append.
- Getting a `AI.UIMessageChunk` stream from `streamText()` differs by major: v6
  offers `result.toUIMessageStream()`, which v7 deprecates in favour of the
  standalone `toUIMessageStream({ stream })`. A consumer pins one major and may
  use either; SDK source does not call it at all.

## Narrowing `data-*` parts

- Narrow `data-*` parts structurally by prefix (the `data-*` wildcard row in `src/vercel/codec/index.ts`), never by casting to a hand-written shape like `as { id?; data? }`. `AI.isDataUIPart()` is fine where a real `UIMessage` part is in hand.
