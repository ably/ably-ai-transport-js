# Logging Pattern

## Logger Interface

The SDK defines a `Logger` interface with one method per log level, each taking a message and an optional `LogContext`, plus a `withContext` method for creating child loggers with persistent context. `Logger` in `src/logger.ts` is the authoritative definition.

## Log Levels

| Level    | When to use                                                                                                           |
| -------- | --------------------------------------------------------------------------------------------------------------------- |
| `Trace`  | Routine operations: entry point of every key method. The most verbose level.                                          |
| `Debug`  | Useful for debugging but superfluous in normal operation: successful completions, state transitions, decision points. |
| `Info`   | Operationally significant but expected: lifecycle events.                                                             |
| `Warn`   | Not an error yet, but could cause problems: unexpected but recoverable states.                                        |
| `Error`  | An operation has failed and cannot be automatically recovered.                                                        |
| `Silent` | No logging.                                                                                                           |

Levels are hierarchical. Setting the level to `Debug` suppresses `Trace` but shows everything else.

## Logger Initialization and Propagation

Create the logger once in the top-level component a consumer creates, then propagate it down via constructor injection. Use `withContext` to add identifying metadata at each layer:

```ts
// Top level: always resolves a logger, defaulting to Silent
this._logger = (options.logger ?? makeLogger({ logLevel: LogLevel.Silent })).withContext({
  component: 'Foo',
});

// Passed to child components: always the resolved logger, so context
// accumulates and an omitted logger still resolves to the Silent default.
this._bar = createBar(this._logger);

// Child adds its own context
this._logger = logger?.withContext({ component: 'Bar' });
```

A top-level component accepts `logger?` but never stores an unresolved one: it
resolves to the Silent default at construction. Only sub-components take
`logger?` and pass it down.

Context accumulates: a log call from the child includes the parent's context plus `component: 'Bar'` automatically. Context provided in individual log calls overrides matching keys from the parent.

## Custom Log Handler

The logger delegates to a `LogHandler` function. A default `consoleLogger` is provided, but users can supply their own:

```ts
type LogHandler = (message: string, level: LogLevel, context?: LogContext) => void;
```

`src/core/agent/message-streams.ts` is the reference implementation to copy
from. The examples below are deliberately generic (`DefaultFoo.bar()`) so they
cannot drift against a rename: read the real strings off the code, not from
here.

The default console logger formats as:

```
[2026-03-19T12:00:00.000Z] DEBUG ably-ai-transport: <message>, context: {"key":"value"}
```

## Message Format

Log messages follow the pattern `ClassName.methodName(); <description>`.
Prefix with the component a reader would name: the class where one backs the
component (`DefaultFoo.`), the public component name where a factory composes
an object literal (`Foo.`), and the bare function name for a standalone helper
(`fooBar`). An internal part that a public component is put together from logs
under the public method it serves, so one operation reads as one in the log.

```ts
// Method entry (trace)
this._logger.trace('DefaultFoo.bar();');

// Successful completion (debug)
this._logger.debug('DefaultFoo.start(); started', { id });

// With context object
this._logger.debug('DefaultFoo.bar(); promoting serial', { msgId, serial });

// Decision/branch (debug)
this._logger.debug('DefaultFoo.bar(); taking the resume path', { id, reason });

// Warning
this._logger.warn('DefaultFoo.bar(); unexpected message action', {
  action,
  serial: message.serial,
});

// Error
this._logger.error('DefaultFoo(); subscribe failed');
```

## When to Log at Each Level

- **Trace**: at the entry of every key public or internal method. The
  baseline for understanding call flow.
- **Debug**: after an operation completes, when taking a branch, or when state
  changes.
- **Info**: operationally significant but expected lifecycle events
  (a component's lifecycle).
- **Warn**: not yet an error, but something that could cascade.
- **Error**: immediately before throwing or rejecting, and when a
  developer-provided callback throws (e.g. `callback threw`, with the error in
  context). A failure is logged once, where it is detected and with its
  detail. Code that wraps it and rethrows, or that rejects again with an error
  already reported, does not log it a second time.

## Context Objects

Pass structured data as the second argument, not interpolated into the message string:

```ts
// Good: structured context
this._logger.debug('DefaultFoo.end(); ended', { id, reason });

// Bad: data in the message string
this._logger.debug(`DefaultFoo.end(); ${id} ended with reason ${reason}`);
```

Use context for IDs, counts, states, and parameters. Keep context objects shallow.

## What NOT to Log

- **Ably channel instances**: they are large objects that produce unreadable output and can leak internal state. Log the channel name or state instead.
- **Full message payloads**: log serials or IDs, not content.
- **Sensitive data**: API keys, tokens, credentials.
