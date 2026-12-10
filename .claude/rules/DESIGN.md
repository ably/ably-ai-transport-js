# Code design

- **Public API** is exactly what an entry point's `index.ts` re-exports. Adding to it is a promise that only a breaking release can withdraw.
- **Composition, not inheritance.** No class extends another of the SDK's own. A class extends a dependency's class only where that dependency's API is a class its users extend.
- **Dependency injection** through constructors or options; no singletons or service locators. Module-level state, where unavoidable, says at its declaration why. Platform globals (`fetch`, timers) are called directly and replaced in tests.
- **Shape follows use.** A thing a consumer holds is a public interface `Foo` implemented by an internal `DefaultFoo`, created through a factory (`createFoo()`). A part only a factory composes is a plain class or object literal. A framework subclass that users extend is exported as the class itself.
- **Fields** are `private readonly _name`; public state is exposed through getters typed as the interface.
- **Classes** hold state, subscriptions or a lifecycle; everything else is a plain function.
