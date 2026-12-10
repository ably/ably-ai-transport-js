# Types

- Don't use `any`. If a dependency types something as `any`, check it at runtime and cast it to the narrowest type, with a `// CAST:` comment.
- Don't use `as`, except at a trust boundary, after a runtime guard, or to work around a TypeScript limitation. Always add a comment saying why. Don't cast to a hand-written shape to narrow a union; narrow it structurally.
- Don't use `unknown` where a concrete type exists. A promise that is awaited only for ordering may be `Promise<unknown>`, and the code should document that.
- Don't use `!`, `@ts-ignore`, `@ts-expect-error` or `@ts-nocheck`. An `eslint-disable-next-line` specifies the narrowest rule and ends with `-- reason`.
- Use dependencies' own types, extending them where needed, and never redefine them, so that a change in their types breaks the build here. Prefer structural interfaces that their types already satisfy over wrappers.
- Validate wire data that crosses a trust boundary with runtime guards, and convert it into a typed interface.
