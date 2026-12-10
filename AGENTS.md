# AGENTS.md

`@ably/ai-transport` carries AI provider events over Ably channels: an agent adapter publishes them through a provider's codec, and a decoder turns what the channel delivers back into those events. It never assembles messages; the application, or the framework a client adapter feeds, does that.

## Where guidance lives

- `.claude/rules/` holds project-wide policy only: comments, design, errors, logging, promises, tests, types.
- Guidance about one part of the code base sits beside it, in module doc comments or an `AGENTS.md` in its directory. Each `AGENTS.md` has a `CLAUDE.md` next to it containing only `@AGENTS.md`.
- These files state conventions and the reasons for them. Leave out anything an agent can read off the code or the config, and use generic examples (`Foo.bar()`) rather than real symbols, which drift.

## Conventions

- **Channel state names in prose** are UPPERCASE and bare (no backticks or quotes): ATTACHED, DETACHED, SUSPENDED, FAILED, … Lowercase when used as a verb ("before re-attaching").
- **JSDoc on every exported type and member**, describing the contract rather than restating the name. For a callback or hook, say whether it is called with a value to observe, to mutate in place, or to return a replacement.
- **Imports**: dependencies as namespaces (`import * as Ably from '@ably/pubsub-core'`, `import type * as AI from 'ai'`), named only where the dependency exports the namespace itself or a heritage clause needs it. Source uses `@ably/pubsub-core`, never a per-side Pub/Sub package: the application picks its side and hands over a channel. Provider SDKs are type-only imports, except in a client adapter that extends a framework class at runtime, which gets its own entry point.
- **No speculative code.** Every added line is used by the current task; remove what a change leaves dead.

## What a complete change includes

- **Bug fix**: a test seen failing before the fix.
- **New behaviour or public API**: tests, JSDoc, and the usage in `README.md`.
- **Breaking change**: also the migration guide for the next major in `docs/migrations/`.
- **Internal change**: tests for behaviour that changed; no docs.

Do not edit `CHANGELOG.md` or the package `version`: `/release` writes both.

Before presenting a change, run `pnpm run precommit` and `pnpm test`, and fix warnings as well as errors. For a large or risky change, also run `/code-review-all`.

## Submodules

- Never edit `ably-common/` or `specification/` in place. Bump a submodule only to a commit that already exists upstream; if one needs a change, say so and let the user make it in a real clone.
- `specification/` is stale and unmaintained: do not cite it or gate work on it, and add no new `// Spec: AIT-*` references. Existing ones may stay.
