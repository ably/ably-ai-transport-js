# Lint rules of the project's own

`rules/` holds the conventions that are this project's own and that syntax alone decides, and `rule-tests/` holds a test for each. This file covers where a convention goes, how a rule is written, and what carries to a repository in another language.

## Where a convention goes

- Use a rule or an option that the language's linter already has. It knows the types, and its report is the one a contributor expects.
- Write a rule here when the convention is the project's own. ast-grep reads the syntax tree and no types, so a convention that depends on what an expression is belongs in the language's linter.
- Leave a convention in prose when it takes judgement. A rule that reports legitimate code gets suppressed, and then it checks nothing.
- The change that adds a rule fixes every site the rule reports and deletes the prose the rule replaces, so the rule is an error from its first commit and the convention is stated once.

## Writing a rule

- One rule per file, named for its `id`. The `id` says what holds (`foo-is-bar`) or what is absent (`no-foo`).
- `message` says what is wrong at the reported site, and `note` says what to write. An agent reads the lint report and not this file, so the two together are enough to make the fix. A rule has no fixer.
- `severity` is `error`. A convention that may be broken is not a rule.
- `files` names the trees the convention binds. A convention for the published source rarely holds for the tests.
- The rule's test lists code it must accept and code it must report. Put the nearest legitimate code among the accepted cases, since that is where a rule goes wrong. Write each case as a YAML block scalar, because code is full of characters that YAML reads as structure. A test does not honour a suppression comment.
- Lint runs the tests before the scan, so a broken rule fails lint.
- Suppress a legitimate exception on the line above it with `// ast-grep-ignore: <rule-id> -- <reason>`. The reason says why the rule is wrong there.

## In another language

- `sgconfig.yml`, the two directories, the lint command that runs the tests and then the scan, and everything above carry over unchanged.
- A rule's `id`, `message` and `note` carry over wherever the convention does, so one convention reads the same in every repository.
- A rule's `language` and `rule` are written again. Node kinds belong to a grammar, so a rule's tests are the statement of what it must do in the new one.
