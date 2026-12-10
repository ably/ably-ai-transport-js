# Minimal demo

The demo is an application, so it pins one AI SDK major (`^7`) and uses that
major's spelling, such as the standalone `toUIMessageStream({ stream })`
rather than v6's `result.toUIMessageStream()`.

It reads the SDK's declarations through `link:../..`, and those name the
root's `ai`, so the demo compiles only while its own `ai` agrees with the
root's: two releases can disagree on a type both use, such as
`providerMetadata`. Keep the demo's lockfile resolving the same `ai` release
as the root's lockfile, with the provider packages released alongside it, and
move it when the root's moves.
