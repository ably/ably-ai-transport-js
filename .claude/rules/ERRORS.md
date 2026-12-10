# Errors

## Type and codes

- `Ably.ErrorInfo` is the only error type: no custom error classes, no plain `Error`. Throw it directly; where a rejection must be typed `Error`, cast with `as unknown as Error`.
- Codes are the `ErrorCode` enum in `src/errors.ts`. Each is either a code from `ably-common/protocol/errors.json` or a custom one in the `104xxx` range. Keep the set small: one code per recovery action a caller would switch on, not one per failure.
- The `statusCode` is the code's first three digits (`40003` → `400`). A `104xxx` code takes the HTTP status that fits.

## Messages

Lowercase, in the form `unable to <operation>; <reason>`, with dynamic context allowed after the reason. Never `cannot …`, `failed to …` or `Could not …`.

When re-throwing, pass the original as `cause` (the fourth argument).

## Delivering errors

- Synchronous call → throw; awaited call → reject; background failure with no caller → an `error` event; per-operation notification → an `onError` option. One mechanism per error: never both emit and throw it.
- Make fatal ("create a new instance") and recoverable ("try again") errors distinguishable.
- Validate at the public boundary (network data, user input, developer callbacks) and fail fast; trust internal state.
- Wrap every call into developer code in try/catch, so one bad handler neither breaks the SDK nor stops other handlers.
- Never swallow an error silently. A deliberately best-effort operation says so in a comment.
- Never retry without backoff and a limit.
- Document a public method's error conditions with `@throws`.

## Testing

Assert errors with the `ErrorInfo` matchers in `test/helper/expectations.ts` (`toBeErrorInfo`, `toThrowErrorInfo`, …), which compare only the fields given.
