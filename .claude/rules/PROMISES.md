# Promises

Use `async`/`await` with `try`/`catch`, not `.then()`/`.catch()` chains. The exceptions, each commented with its reason:

- A fire-and-forget promise where awaiting would block a value the caller needs now; the comment names the route its failure takes instead.
- `.then(() => value)` to tag a void promise in a `Promise.race`.
- A no-op `.catch()` on a promise the caller may never await, to prevent an unhandled rejection; the comment says where the failure still surfaces.
