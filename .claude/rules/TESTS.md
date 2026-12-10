# Tests

There are two tiers. Unit tests (`pnpm test`) run against mocks and cover every code path. Integration tests (`pnpm run test:integration`) run against real Ably and cover user-visible scenarios end to end.

## Unit

- Every exported function and non-trivial module has its own test file. Aim for 90%+ line coverage.
- Mock at the boundary the code talks to (the channel it is given, the messages it is given), not the Ably SDK.
- Never use a clock. Let async work run with `flushMicrotasks()` or `nextMacrotask()`, and close open streams with a terminal event.
- Cover error handler isolation, state transitions and invalid input here, not in integration tests.

## Integration

- Add a scenario only when it depends on behaviour the platform decides and a mock cannot reproduce.
- Each test uses only the public API and reads as the code a developer would write. Helpers cover only what a developer would not write (a channel name, a fixture stream, waiting for a delivery), never a sequence of API calls.
- Await the event you need, never a timer. Vitest's test timeout is the only deadline.
- Use fixture event streams only. Do not make LLM calls.
