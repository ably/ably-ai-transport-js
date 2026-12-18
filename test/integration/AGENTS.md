# Integration tests

## What earns a scenario

A scenario belongs here when it tests platform behaviour that a mock cannot reproduce: message streams and their patches, the patch rollup, the whole-message update that history and a late subscriber receive for a patched message, an adapter adopting a stream another left open, `untilAttach` paging and serial allocation, echo of the ephemeral flag, and detach timing.

The suites' clients set `appendRollupWindow` to 0, so a test can count one delivery per patch. A scenario about the rollup itself uses the default window.

Don't assert whether an ephemeral message reaches history, because the sandbox can serve it from memory.

## Conventions

- Get channels from `pubsubClient()` with `uniqueChannelName()`, as an application would. Close clients in `afterEach` with `closeAllClients()`.
- A subscriber is a `channel.subscribe` listener, as an application's is. Awaiting that subscribe is the attach barrier.
- The agent and the browser each get their own connection.
- Await deliveries with `createMessageRecorder()`. To wait for a partial reply, wait for a delta, because the start event is a separate message.
- History needs no retry, because `untilAttach` bounds it.
