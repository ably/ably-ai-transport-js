# Promises

Use `async`/`await` with `try`/`catch`, not `.then()`/`.catch()` chains. There are three exceptions. Each must be plain from the code, since `src/` carries no inline comments (see COMMENTS.md):

- A fire-and-forget promise where awaiting would block a value the caller needs now, and the awaited work reports its own failure by another route (an error event, a stream the caller already holds, or the next call on the same object). The call is marked with `void`.
- `.then(() => value)` to tag a void promise in a `Promise.race`.
- A promise the caller may never await is passed to `settled` (`src/utils.ts`), so an ignored rejection cannot surface as an unhandled one. The same promise still rejects for anyone who does await it.
