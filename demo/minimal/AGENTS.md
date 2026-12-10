# Minimal demo

The demo is an application, so it pins one AI SDK major (`^7`) and uses that major's spelling, such as the standalone `toUIMessageStream({ stream })` rather than v6's `result.toUIMessageStream()`.

It reads the SDK's declarations through `link:../..`, and those declarations refer to the root's `ai`. The demo therefore compiles only while its own `ai` is the same release as the root's: two releases can differ on a type both use, such as `providerMetadata`. Keep the demo's lockfile resolving the same `ai` release as the root's lockfile, along with the provider packages released alongside it, and update the demo's lockfile when the root's lockfile changes.
