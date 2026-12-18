/** The name of every message the AG-UI adapter publishes. */
export const AG_UI_MESSAGE_NAME = 'ag-ui-events';

/**
 * An event with its enum-typed `type` as the string literal the enum member
 * holds, so a `switch` over `type` narrows on string literals and the
 * `@ag-ui/core` enum stays a type-only import.
 * @template E - The event union.
 */
export type PlainTyped<E> = E extends { type: infer T extends string } ? Omit<E, 'type'> & { type: `${T}` } : never;
