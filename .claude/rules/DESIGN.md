# Code design

- The public API is whatever an entry point's `index.ts` re-exports, and adding to it is a commitment because removing it later requires a breaking release.
- Use composition, not inheritance, so no class extends another class from the SDK, except that a class may extend a dependency's class when that dependency's API is a class that its users are expected to extend.
- Inject dependencies through constructors or options rather than using singletons or service locators, keep state out of module scope unless it is unavoidable and then name it for what it holds, and call platform globals (`fetch`, timers) directly and replace them in tests.
- Choose the structure based on how the code is used: if a consumer keeps a reference to it, define a public interface `Foo`, implement it with an internal `DefaultFoo`, and create it through a factory (`createFoo()`); if only a factory composes the part, use a plain class or object literal; if users extend a framework subclass, export the class itself.
- Fields are `private readonly _name`, and public state is exposed through getters typed as the interface.
- Use a class when the code holds state, subscriptions or a lifecycle, and make everything else a plain function.
