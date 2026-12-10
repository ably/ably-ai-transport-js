# Integration tests

## What earns a scenario

Platform behaviour a mock cannot reproduce: message appends, the append rollup, the full-content update the first append after an attach becomes, `untilAttach` paging and serial allocation, echo of the ephemeral flag, and detach timing.

The suites' clients set `appendRollupWindow` to 0, so a test can count one delivery per append; a scenario about the rollup itself uses the default window.

Don't assert whether an ephemeral message reaches history: the sandbox can serve it from memory.

## Conventions

- Get channels from `pubsubClient()` with `uniqueChannelName()`, as an application would; close clients in `afterEach` with `closeAllClients()`.
- Awaiting `channel.subscribe(decoder.receive)` is the attach barrier.
- The agent and the browser each get their own connection.
- Await deliveries with `createDeliveryRecorder()`. To wait for a partial reply, wait for a delta: the start event is a separate message.
- History needs no retry: `untilAttach` bounds it.
