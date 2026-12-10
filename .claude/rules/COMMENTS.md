# Comments

## What `src/` carries

Source under `src/` carries three kinds of comment and no others:

- **JSDoc on an exported symbol** and on the members of an exported interface,
  type or class that are not `private`. It states the contract: what a caller
  or implementor needs to know.
- **`// CAST:` comments**, which TYPES.md requires on every cast.
- **`eslint-disable` directives**, each with its `-- reason`.

There are no module header comments, no JSDoc on a symbol that is not
exported, and no inline comments explaining a line.

**Why:** a comment that explains away something odd in the code leaves the odd
thing in place, and drifts as the code moves on. Without the comment the code
has to be right and readable by itself.

**How to apply:** where code would need a comment to be understood, change the
code: a name that says what the value is for, a small function whose name
states the intent, a type that rules the bad case out. Where a comment would
admit a gap, a defensive fallback or a workaround, close the gap. What an
adapter writes to the channel is part of its contract, so it is documented on
the adapter's exported factory. The reasons behind a design belong in the
commit message, the PR description and the agent context files.

Tests and the demo are not held to this: a test's comments may explain a
fixture or a cast, and the demo's comments teach.

## Anchor to the present

Comments, and JSDoc, test descriptions, and documentation prose, must
describe what the code does **today**, or call out future work still needed.
They must never anchor to how the code used to be.

Avoid backward-looking phrasing:

- "Replaces the standalone `Foo` event"
- "Previously consumed `bar`"
- "Now-removed `Baz`" / "no longer does X"
- "Pre-PR-3 behaviour" / "Phase A of the migration"

**Why:** comments anchored to removed code rot. They mean nothing to a reader
who never saw the old shape, and they age into confusing noise as the code
evolves. A second source of truth for history that drifts the moment the code
moves on.

**Where migration context belongs:** the commit message and PR description, not
the code. "This replaces…", "migrated from…", and which change came before are
history, and the history is the right place for them.

**How to apply:** describe the current behaviour and the reason for it, in the
present tense, without reference to the prior design. If a behaviour deserves
narrative (e.g. "errors surface via the run-end event plus headers"), state it
as the present-day contract. The same rule applies to JSDoc, test
descriptions, and docs.
