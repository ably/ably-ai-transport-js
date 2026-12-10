# Testing Strategy

## Two tiers

| Tier            | Command                     | Runs against       | What it proves                               |
| --------------- | --------------------------- | ------------------ | -------------------------------------------- |
| **Unit**        | `pnpm test`                 | Mocks only         | Every code path works correctly in isolation |
| **Integration** | `pnpm run test:integration` | Real Ably channels | Happy path works end-to-end over real Ably   |

Config: `vitest.config.ts` (unit, excludes the integration tier by filename)
and `vitest.config.integration.ts` (`*.integration.test.ts`).

## Unit tests

### Scope

Every exported function and every non-trivial internal module gets its own test file. Tests live under `test/`, mirroring the `src/` layout. Aim for 90%+ line coverage.

### Style

- `flushMicrotasks()` or a `setImmediate` hop (`nextMacrotask()`) to let async work run; never a clock in a test.
- For streams that stay open, simulate a terminal event to close deterministically, then drain the reader.

### What to unit test

- All code paths in every module: success, error, edge cases
- Error handler isolation (one throwing handler doesn't kill others)
- State transitions: the per-writer key table, the append chain and its repair, the decoder core's version guard and the state it frees when a stream ends
- Invalid input validation

## Integration tests

### Scope

Prove the system works over real Ably. Don't duplicate unit-test edge cases. Each test exercises a user-visible scenario end-to-end. Use fixture event streams (deterministic, no LLM calls needed).

### What every test in the tier owes

Each one has three jobs, and they matter equally: exercise only the public API (what an `index.ts` re-exports, never a private field), read as the code a developer would write to get the behaviour, and fail when the behaviour breaks. The second one constrains how a test is written. The API calls stay in the body of the test, and helpers cover only what a developer does not write themselves: a channel name, a fixture stream, and waiting for a delivery. A local helper that wraps a sequence of API calls hides the thing the test exists to show.

### What NOT to integration test

- Encoding/decoding edge cases (unit tests)
- Error handler isolation (unit tests)
- Invalid input validation (unit tests)
