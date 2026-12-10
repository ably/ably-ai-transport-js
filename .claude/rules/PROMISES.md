# Promises

Use `async`/`await` with `try`/`catch`, not `.then()`/`.catch()` chains. There are three exceptions. Each needs a comment giving its reason:

- A fire-and-forget promise where awaiting would block a value the caller needs now. The comment says how its failure is reported instead.
- `.then(() => value)` to tag a void promise in a `Promise.race`.
- A no-op `.catch()` on a promise the caller may never await, to prevent an unhandled rejection. The comment says where the failure is still reported.
