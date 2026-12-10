# Tests

- A codec suite round-trips through `helper/wire.ts`, which reproduces what a subscriber receives from a real channel. A client adapter's suites build their channel's contents with its `channelWireOf` / `channelWireAcross`, so serials sort as Ably's do.
- A decoder test hands the decoder fixture messages; it needs no channel.
- A client adapter is also tested through its framework's own client, so the framework's reducer, stop and resume run against it: `AbstractChat` stands in for `useChat`, and the AG-UI agent runs through AG-UI's own `runAgent()`, `abortRun()` and `connectAgent()`, extended by a subclass as applications extend it.
- Replace a backend at `fetch`: `vi.stubGlobal` for the `useChat` transport, `HttpAgent`'s `fetch` option for the AG-UI agent.
- Don't assert the AI SDK's internal accounting (callback counts, logs); it moves between patch releases. Assert what matters here. A test of a behaviour some supported `ai` releases lack detects it and skips.
