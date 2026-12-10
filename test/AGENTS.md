# Tests

An adapter to a provider's client framework is also tested through that framework's own client, so the framework's reducer, stop and resume run against it: the `useChat` transport has a suite that drives it with the AI SDK's `AbstractChat`, beside its per-module suites. The AG-UI agent is AG-UI's own `HttpAgent`, so its suite drives it through AG-UI's own `runAgent()`, `abortRun()` and `connectAgent()`, and AG-UI's event checks and reducer run in every run it reads. An application extends the agent, so the suite extends it too, with a subclass whose `connect()` gives `connectAgent()` its events.

- Mock the channel rather than the Ably SDK; shared mocks live in `test/helper/`. `test/helper/mock-channel.ts` is the channel an adapter writes to: it records publishes, appends and updates. A decoder takes messages, not a channel, so a decoder test hands it fixture messages directly. A client adapter reads the channel it is handed, so its suites get one from `test/helper/read-channel.ts` that serves history and live delivery and moves through its states as ably-js does. `test/helper/test-codec.ts` is a `defineCodec` codec that belongs to no provider.
- An adapter's backend is replaced at `fetch`: with `vi.stubGlobal`, undone in `afterEach`, for the `useChat` transport, and through `HttpAgent`'s own `fetch` option for the AG-UI agent.
- A codec suite round-trips through `test/helper/wire.ts`, which turns what the codec encoded into the inbound messages a subscriber would receive, with the serial bookkeeping the pipe writer does on a real channel, and decodes them back through a fresh decoder core on each call, since a codec holds no state of its own. A client adapter's suites build what its channel carries with the same file's `channelWireOf`, and `channelWireAcross` where the channel holds history, whose serials sort in publish order as Ably's do, since the `useChat` transport and the decoder's version guard compare serials.

`test/core/adapter/agent-adapter.test.ts` composes the real test codec with the real adapter against the mock channel, and `test/core/decoder/decoder.test.ts` decodes what the test codec encoded, so both codec boundaries are guarded in the fast tier as well.

**Do not assert the AI SDK's internal accounting.** Callback call-counts, log
output and similar implementation details move between AI SDK releases,
including within a single major through patch bumps. Assert the property that
matters to this SDK (a stream is consumed, a message lands, ordering holds) and
let their bookkeeping vary. A test that pins an exact count is testing their
code and will break on an upgrade that changed nothing here.
