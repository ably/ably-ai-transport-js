# Errors

## Type and codes

- `Ably.ErrorInfo` is the only error type. Don't write custom error classes or throw a plain `Error`. Throw `Ably.ErrorInfo` directly. Where a rejection must be typed `Error`, cast with `as unknown as Error`.
- Codes are the `ErrorCode` enum in `src/errors.ts`. Each is either a code from `ably-common/protocol/errors.json` or a custom one in the `104xxx` range. Keep the set small: one code per recovery action a caller would switch on, not one per failure.
- The `statusCode` is the first three digits of the code (`40003` → `400`). A `104xxx` code takes the HTTP status that fits.

## Messages

Messages are lowercase and take the form `unable to <operation>; <reason>`. Dynamic context may follow the reason. Don't start messages with `cannot …`, `failed to …` or `Could not …`.

When re-throwing, pass the original error as `cause` (the fourth argument).

## Delivering errors

- Use one mechanism per error, chosen by how the error arises: a synchronous call throws; an awaited call rejects; a background failure with no caller emits an `error` event; a per-operation notification goes to an `onError` option. Never both emit and throw the same error.
- Make fatal errors ("create a new instance") distinguishable from recoverable ones ("try again").
- Validate at the public boundary (network data, user input, developer callbacks) and fail fast. Trust internal state.
- Wrap every call into developer code in try/catch, so one bad handler doesn't break the SDK or stop other handlers from running.
- Don't swallow an error silently. If an operation is deliberately best-effort, say so in a comment.
- Don't retry without backoff and a limit.
- Document a public method's error conditions with `@throws`.

## Testing

Assert errors with the `ErrorInfo` matchers in `test/helper/expectations.ts` (`toBeErrorInfo`, `toThrowErrorInfo`, …). They compare only the fields given.
