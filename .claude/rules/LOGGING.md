# Logging

## Levels

| Level   | Use for                                                                                  |
| ------- | ---------------------------------------------------------------------------------------- |
| `trace` | Entry to every key method.                                                               |
| `debug` | Completions, branches taken, state changes.                                              |
| `info`  | Expected lifecycle events.                                                               |
| `warn`  | Unexpected but recoverable states that could cascade.                                    |
| `error` | Immediately before throwing or rejecting, and when a developer-provided callback throws. |

## Format

Messages read `Component.method(); <description>`, where the component is the class backing it (`DefaultFoo`), the public name of a factory-built object (`Foo`), or a standalone function's own name. Data goes in the context object, never interpolated into the message:

```ts
this._logger.debug('DefaultFoo.end(); ended', { id, reason });
```

Keep context shallow: IDs, serials, counts, states. Never log channel instances (log the name or state), message payloads, or credentials.

## Propagation

A top-level component a consumer creates resolves its `logger?` option at construction, defaulting to `LogLevel.Silent`, and passes the resolved logger to its children. Each layer adds `withContext({ component: '…' })`, so context accumulates.
