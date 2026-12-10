# Tests

Two tiers: unit tests (`pnpm test`) against mocks, covering every code path; integration tests (`pnpm run test:integration`) against real Ably, covering user-visible scenarios end to end.

## Unit

- Every exported function and non-trivial module has its own test file; aim for 90%+ line coverage.
- Mock at the boundary the code talks to (the channel it is handed, the messages it is given), not the Ably SDK.
- Never a clock: let async work run with `flushMicrotasks()` or `nextMacrotask()`, and close open streams with a terminal event.
- Cover error handler isolation, state transitions and invalid input here, not in integration tests.

## Integration

- A scenario earns its place only when it depends on behaviour the platform decides and a mock cannot reproduce.
- Each test uses only the public API and reads as the code a developer would write. Helpers cover only what a developer would not write (a channel name, a fixture stream, waiting for a delivery), never a sequence of API calls.
- Await the event you need, never a timer. Vitest's test timeout is the only deadline.
- Fixture event streams only; no LLM calls.
