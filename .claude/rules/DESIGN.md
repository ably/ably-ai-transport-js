# Code design

## Public API

That `index.ts` is the authoritative list of what is public: only
what it re-exports is public API.

## Composition, not inheritance

The adapter and the decoder are assembled from parts, not class hierarchies.
An event writer composes a sink, which turns each event into channel writes.
The codec sink composes the codec, the writer's headers and a pipe writer; a
pipe writer composes the key table from a codec's stream keys to message
streams, and stamps the markers a decoder reads; a message stream holds one
message's appends, its content and its repair. A pipe driver composes an event
writer and the source it reads into it. A decoder composes the decoder core,
the codec and one event emitter for deliveries and errors. No class extends
one of the SDK's own. A class extends a dependency's class only where that
dependency's API is the class: the event emitter extends Pub/Sub's, and the
AG-UI agent extends AG-UI's `HttpAgent`, since AG-UI's agents are subclasses
of its `AbstractAgent`, so it works wherever an `HttpAgent` does and replaces
only where a run's events come from. Each part is constructed and injected,
and each layer wires the layer below it.

The split follows what a part's state is scoped to. One message's pending
appends and content live in its message stream; the live keys of one event
writer, a pipe's included, live in its pipe writer; the event writer itself
holds only the order of its writes and whether it has stopped or closed, so an
adapter holds none of its own and needs no `close`. State scoped to a
channel's reader (the decoder core's table of the streams in flight, opened by
the writer's `stream` marker and freed by its `ends` marker) lives in the
decoder. A codec holds no state, so one codec value serves every adapter and
decoder that uses it.

The split also follows what outlives the codec. Streaming patches, which
mutate one message per response through the Pub/Sub SDK's message stream, are
to replace the codec. The codec, the codec sink, the pipe writer's key table
and markers, and the decoder core's stream tracking are the codec's wire
format and go with it; the message stream here stands in for the SDK's and
gives way to it; the event writer, the pipe drivers and the adapter's surface
stay. So nothing that stays reads a codec's stream keys or markers: the event
writer reaches them only through its sink, and a sink of another kind takes
the codec sink's place.

## Dependency injection

All dependencies are passed through constructors or option objects. There are
no singletons or service locators. The one module-level registry is the
`useChat` transport's table of reader closes in flight, keyed by channel
(`src/vercel/chat-transport/turn-reader.ts`): a reader must not subscribe
until the previous reader on its channel has detached it, even one another
chat transport opened, and nothing else connects the two.
Platform globals the runtime provides, such as `fetch` and timers, are called
directly rather than injected, and a test replaces them with `vi.stubGlobal`
or fake timers. The AG-UI agent posts through `HttpAgent`'s own `fetch`
option instead, as `HttpAgent` does.

## Class pattern

The shape a component takes is a choice with a reason, not a single mandate:

- **Interface + `Default*` class** where a consumer holds the thing: define a
  public **interface** for the contract (`Foo`) and implement it with a
  **`Default*` class** (`DefaultFoo`). The interface is public API; the class
  is internal.
- **Plain internal class or factory-composed object literal** where the
  component is only ever composed by a factory in the same layer. Nothing
  outside names the type, so an interface would be ceremony.
- **Exported subclass of a framework's class** where the framework's API is
  a class its developers create with `new` and extend, as AG-UI's agents are.
  AG-UI leaves members such as `connect()` to a subclass, and a factory that
  returns a ready object puts them out of reach, so the class itself is the
  entry point, with no factory in front of it. Its public and protected
  members are public API, the ones it inherits included. Fields the
  framework's own copy of an instance skips, as AG-UI's `clone()` skips the
  constructor, are set again where it copies, so they cannot be `readonly`.

### Private state

Use `private readonly` fields with an underscore prefix. Store all
constructor-injected dependencies as private fields:

```ts
class DefaultFoo<TEvent, TMessage> implements Foo<TMessage> {
  private readonly _dep: SomeDependency<TMessage>;
  private readonly _logger: Logger;

  constructor(options: FooOptions<TEvent, TMessage>) {
    this._dep = options.dep;
    this._logger = options.logger.withContext({ component: 'Foo' });
  }
}
```

### Property access

Expose public state via getters that return the interface type, not the
implementation.

### Factory functions as entry points

Public entry points (`createFoo()`) are factory functions that instantiate and
wire up the internal classes. Consumers never call `new Default*` directly.
The one class a consumer creates with `new` is the AG-UI agent, which is
exported for applications to extend (see Class pattern).

### Classes vs plain functions

- **Class** when a component holds state, manages subscriptions, or has a
  lifecycle (construct/dispose): the adapter, the decoder and the parts they
  compose.
- **Plain function** for stateless transformations, one-shot utilities, and a
  codec row's encode and decode. Input in, output out, no retained state.
