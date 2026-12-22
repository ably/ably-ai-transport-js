# AGENTS.md

`@ably/ai-transport` sends AI provider events over Ably channels. An agent adapter writes a provider's events to the channel, each as the `data` of an Ably message, with a stream's deltas sharing one message through a Pub/Sub message stream, and the application reads the events back with its Pub/Sub client. It never assembles messages. The application, or the framework a client adapter feeds, does that.

## Where guidance is kept

- `.claude/rules/` contains project-wide policy only: comments, design, errors, logging, tests, types.
- A convention that a tool can check is a lint rule and is not repeated in prose. Use a rule or an option that ESLint or one of its plugins already has. Where the convention is the project's own, write an ast-grep rule in `ast-grep/rules/`, with a `message` and `note` that let the lint report alone tell an agent what is wrong and what to write. Suppress a legitimate exception with `// ast-grep-ignore: <rule-id> -- <reason>`.
- Guidance about one part of the code base sits beside it, in module doc comments or an `AGENTS.md` in its directory. Each `AGENTS.md` has a `CLAUDE.md` next to it containing only `@AGENTS.md`.
- These files state conventions and the reasons for them. Leave out anything an agent can read off the code or the config. Use generic examples (`Foo.bar()`) rather than real symbols, which drift.

## Conventions

- Channel state names in prose are UPPERCASE and bare (no backticks or quotes): ATTACHED, DETACHED, SUSPENDED, FAILED, … Use lowercase when the word is a verb ("before re-attaching").
- Every exported type and member gets JSDoc that describes the contract rather than restating the name. For a callback or hook, say whether it is called with a value to observe, to mutate in place, or to return a replacement.
- Import dependencies as namespaces (`import * as Ably from '@ably/pubsub-core'`, `import type * as AI from 'ai'`). Use named imports only where the dependency exports the namespace itself or a heritage clause needs it. Source uses `@ably/pubsub-core`, never a per-side Pub/Sub package: the application picks its side and passes in a channel. Provider SDKs are type-only imports, except in a client adapter that extends a framework class at runtime, which gets its own entry point.
- Write no speculative code. Every added line is used by the current task. Remove what a change leaves dead.

## What a complete change includes

- A bug fix includes a test seen failing before the fix.
- New behaviour or public API includes tests, JSDoc, and the usage in `README.md`.
- A breaking change also includes the migration guide for the next major in `docs/migrations/`.
- An internal change includes tests for behaviour that changed, and no docs.

Do not edit `CHANGELOG.md` or the package `version`: `/release` writes both.

Before presenting a change, run `pnpm run precommit` and `pnpm test`, and fix warnings as well as errors. For a large or risky change, also run `/code-review-all`.

## Submodules

- Never edit `ably-common/` or `specification/` in place. Bump a submodule only to a commit that already exists upstream. If one needs a change, say so and let the user make it in a real clone.
- `specification/` is stale and unmaintained: do not cite it or gate work on it, and add no new `// Spec: AIT-*` references. Existing ones may stay.
