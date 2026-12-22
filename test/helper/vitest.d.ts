import 'vitest';

import type { ErrorInfoCompareType } from './expectations.ts';

interface CustomMatchers<R = unknown> {
  toBeErrorInfoWithCode: (code: number) => R;
  toBeErrorInfoWithCauseCode: (code: number) => R;
  toBeErrorInfo: (params: ErrorInfoCompareType) => R;
  toThrowErrorInfo: (params: ErrorInfoCompareType) => R;
  toThrowErrorInfoWithCode: (code: number) => R;
}

declare module 'vitest' {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-empty-object-type -- an interface merges with vitest's only if it repeats vitest's type parameter, and it adds members by extending alone
  interface Assertion<T = any> extends CustomMatchers<T> {}

  // eslint-disable-next-line @typescript-eslint/no-empty-object-type -- adds members to vitest's interface by extending alone
  interface AsymmetricMatchersContaining extends CustomMatchers {}
}
