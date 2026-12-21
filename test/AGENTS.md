# Tests

- A provider's `format.test.ts` writes events through the provider's adapter over `helper/mock-channel.ts` and asserts what each one wrote: a publish, a stream's open, a patch, a close. It then reads them back through `helper/wire.ts`, which reproduces what a subscriber receives from a real channel. The provider's `agent/adapter.test.ts` covers the adapter's operations. A client adapter's suites build their channel's contents with its `channelWireOf` / `channelWireAcross`, so serials sort the way Ably's do.
- The core's suites write through the adapter in `helper/test-events.ts`, which is written as a provider's adapter is, so nothing they assert belongs to a provider.
- A client adapter is also tested through its framework's own client, so the framework's reducer, stop and resume run against it. `AbstractChat` stands in for `useChat`. The AG-UI agent runs through AG-UI's own `runAgent()`, `abortRun()` and `connectAgent()`, extended by a subclass the way applications extend it.
- Replace a backend at `fetch`: use `vi.stubGlobal` for the `useChat` transport, and `HttpAgent`'s `fetch` option for the AG-UI agent.
- Don't assert the AI SDK's internal accounting (callback counts, logs), because it changes between patch releases. Assert what matters here. If a test covers a behaviour that some supported `ai` releases lack, the test detects that and skips.
