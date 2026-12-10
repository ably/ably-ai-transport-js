# Types

- **No `any`.** Where a dependency types something as `any`, guard it at runtime and cast to the narrowest type with a `// CAST:` comment.
- **No `as`** except at a trust boundary, after a runtime guard, or for a TypeScript limitation, and always with a comment saying why. Never cast to a hand-written shape to narrow a union: narrow structurally.
- **No `unknown`** where a concrete type exists. A promise awaited only for ordering may be `Promise<unknown>`, documented as such.
- **No `!`, `@ts-ignore`, `@ts-expect-error` or `@ts-nocheck`.** An `eslint-disable-next-line` names the narrowest rule and ends with `-- reason`.
- **Use dependencies' own types**, extended where needed, never redefined, so a change in theirs breaks the build here. Prefer structural interfaces their types already satisfy over wrappers.
- **Validate wire data** crossing a trust boundary with runtime guards into a typed interface.
