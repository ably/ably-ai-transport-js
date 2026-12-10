# Minimal demo

Dual support holds for the published package because its `ai` surface is small
and every type in it changed additively across v6 → v7. That is not true of the
AI SDK generally: `ToolExecutionOptions`, for instance, gained both a required
type parameter and a required `context` property in v7, so no single spelling
compiles on both. Dual support is a claim about this package's own use of
`ai`, not about the AI SDK generally. Anything built on top of it, an example
or an application, picks one major and uses that major's spelling;
`demo/minimal` pins `^7` and calls the standalone `toUIMessageStream`.

`demo/minimal` reads the SDK's declarations through `link:../..`, and they
name the root's `ai`, so the demo compiles only while its own `ai` agrees
with the root's. Two releases can disagree on a type both use, such as
`providerMetadata`. So the demo's lockfile resolves the same `ai` release as
the root's lockfile, with the provider packages released alongside it, and
moves when the root's does.
