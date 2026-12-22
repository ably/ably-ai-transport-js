import { fixupConfigRules, fixupPluginRules } from '@eslint/compat';
import typescriptEslint from '@typescript-eslint/eslint-plugin';
import security from 'eslint-plugin-security';
import jsdoc from 'eslint-plugin-jsdoc';
import importX from 'eslint-plugin-import-x';
import simpleImportSort from 'eslint-plugin-simple-import-sort';
import unicorn from 'eslint-plugin-unicorn';
import globals from 'globals';
import tsParser from '@typescript-eslint/parser';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import js from '@eslint/js';
import { FlatCompat } from '@eslint/eslintrc';
import preferArrowFunctions from 'eslint-plugin-prefer-arrow-functions';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const compat = new FlatCompat({
  baseDirectory: __dirname,
  recommendedConfig: js.configs.recommended,
  allConfig: js.configs.all,
});

// The layers of `src`, held by the text of each import: the
// import plugin's path zones need a resolver to take a `.js` specifier to its
// `.ts` file. A provider is any directory of `src/` but `core`, so a new one
// is covered.
const providers = fs
  .readdirSync(path.join(__dirname, 'src'), { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && entry.name !== 'core')
  .map((entry) => entry.name);
const providerDirectory = `^(\\.\\./)+(${providers.join('|')})/`;
const coreLayer = [
  { regex: '^(?!@ably/pubsub-core$)[^.]', message: 'The core imports no provider SDK.' },
  { regex: providerDirectory, message: 'The core imports no provider.' },
];
const providerLayer = [
  { regex: providerDirectory, message: 'A provider imports no other provider.' },
  {
    regex: '^(ably$|ably/|@ably/pubsub-(?!core$))',
    message: 'Source imports @ably/pubsub-core: the application picks its side and passes in a channel.',
  },
];
// A provider's SDK is an optional peer, so nothing loads it at runtime. A
// client adapter that extends its framework's class does load the framework,
// and has an entry point of its own so that only its users do.
const typeOnlySdk = {
  regex: '^(?!@ably/|ably$|ably/)[^.]',
  allowTypeImports: true,
  message: "A provider's SDK is a type-only import: write `import type * as Foo from 'foo'`.",
};
const frameworkClients = ['src/ag-ui/client/**'];
const noSide = {
  regex: '/(agent|client)/',
  message: 'What both sides are built on imports neither side: it would carry that side to the other.',
};
const noClient = {
  regex: '/client/',
  message: "The agent side imports nothing of the client side, so a backend never loads a client's framework.",
};
const noAgent = {
  regex: '/agent/',
  message: 'The client side imports nothing of the agent side, so a browser bundle never carries an adapter.',
};
const noRead = {
  regex: '^(\\.\\./)+(read|format)\\.js$',
  message: "An agent adapter imports its provider's events and write, so it carries no read.",
};
const noWrite = {
  regex: '^(\\.\\./)+(write|format)\\.js$',
  message: "A client adapter imports its provider's events and read, so it carries no write.",
};
// ESLint takes a rule's options from the last block that matches a file, so
// no two layers match the same file.
const layer = (files, patterns, ignores = []) => ({
  files,
  ignores,
  rules: { '@typescript-eslint/no-restricted-imports': ['error', { patterns }] },
});
const layers = [
  layer(['src/core/*.ts'], [...coreLayer, noSide]),
  layer(['src/core/agent/**/*.ts'], [...coreLayer, noClient]),
  layer(['src/core/client/**/*.ts'], [...coreLayer, noAgent]),
  layer(['src/*/index.ts'], [...providerLayer, typeOnlySdk], ['src/core/**']),
  layer(['src/*/*.ts'], [...providerLayer, typeOnlySdk, noSide], ['src/core/**', 'src/*/index.ts']),
  layer(['src/*/agent/**/*.ts'], [...providerLayer, typeOnlySdk, noClient, noRead], ['src/core/**']),
  layer(
    ['src/*/client/**/*.ts'],
    [...providerLayer, typeOnlySdk, noAgent, noWrite],
    ['src/core/**', ...frameworkClients],
  ),
  layer(
    frameworkClients.map((directory) => `${directory}/*.ts`),
    [...providerLayer, noAgent, noWrite],
  ),
];

export default [
  unicorn.configs.recommended,
  jsdoc.configs['flat/recommended-typescript'],
  importX.flatConfigs.recommended,
  security.configs.recommended,
  {
    ignores: [
      '**/eslint.config.js',
      '**/dist',
      '**/node_modules',
      '**/ably-common',
      '**/specification',
      'scripts/**',
      '**/vitest.config.ts',
      '**/vitest.config.integration.ts',
      '**/vite.config.ts',
      '**/vite.cdn.config.ts',
      '**/__mocks__',
      '**/coverage/',
      // Generated API-docs output (gitignored); never source to lint.
      'typedoc/**',
      // Demo apps carry their own lint config and are not in this project's tsconfig.
      'demo/**',
      '.github',
      '.claude/worktrees/**',
      'vercel/**',
      'openai/**',
      'ag-ui/**',
      'anthropic/**',
    ],
  },
  ...fixupConfigRules(
    compat.extends(
      'eslint:recommended',
      'plugin:@typescript-eslint/recommended-type-checked',
      'plugin:@typescript-eslint/strict-type-checked',
      'plugin:@typescript-eslint/stylistic-type-checked',
    ),
  ),
  {
    plugins: {
      '@typescript-eslint': fixupPluginRules(typescriptEslint),
      jsdoc,
      'simple-import-sort': simpleImportSort,
      'prefer-arrow-functions': fixupPluginRules(preferArrowFunctions),
    },

    languageOptions: {
      globals: {
        ...globals.node,
        ...globals.browser,
      },

      parser: tsParser,
      ecmaVersion: 5,
      sourceType: 'module',

      parserOptions: {
        project: ['./tsconfig.json'],
      },
    },

    settings: {
      jsdoc: {
        tagNamePreference: {
          default: 'defaultValue',
        },
      },
    },

    rules: {
      'eol-last': 'error',
      'security/detect-object-injection': 'off',
      'no-redeclare': 'off',
      'simple-import-sort/imports': 'error',
      'simple-import-sort/exports': 'error',
      'unicorn/filename-case': 'error',
      '@typescript-eslint/prefer-nullish-coalescing': 'off',
      '@typescript-eslint/prefer-readonly': 'error',
      '@typescript-eslint/promise-function-async': 'error',
      '@typescript-eslint/ban-ts-comment': [
        'error',
        { 'ts-expect-error': true, 'ts-ignore': true, 'ts-nocheck': true },
      ],
      'arrow-body-style': ['error', 'as-needed'],
      'jsdoc/require-throws-type': 'off',

      'prefer-arrow-functions/prefer-arrow-functions': [
        'error',
        {
          allowedNames: [],
          allowNamedFunctions: false,
          allowObjectProperties: false,
          classPropertiesAllowed: false,
          disallowPrototype: false,
          returnStyle: 'unchanged',
          singleReturnOnly: false,
        },
      ],

      '@typescript-eslint/naming-convention': [
        'error',
        {
          selector: 'typeLike',
          format: ['PascalCase'],
        },
        {
          selector: 'memberLike',
          format: ['camelCase'],
          modifiers: ['private'],
          leadingUnderscore: 'require',
        },
        {
          selector: 'enumMember',
          format: ['PascalCase'],
        },
        {
          selector: 'memberLike',
          format: ['camelCase'],
          modifiers: ['public', 'protected'],
          leadingUnderscore: 'forbid',
        },
      ],
    },
  },
  {
    files: ['**/*.{ts,tsx}'],

    rules: {
      '@typescript-eslint/no-unused-vars': ['error'],
      'import-x/no-unresolved': 'off',
      // Pub/Sub declares Message as a class for its static helpers, but a
      // message is plain data that the adapters copy by spreading.
      '@typescript-eslint/no-misused-spread': [
        'error',
        {
          allow: [{ from: 'package', package: '@ably/pubsub-core', name: ['Message'] }],
        },
      ],
      'no-undef': 'off',
      'no-dupe-class-members': 'off',
      'require-await': 'off',
      'unicorn/prevent-abbreviations': 'off',
      'unicorn/numeric-separators-style': 'off',
      'unicorn/prefer-event-target': 'off',
      'unicorn/no-static-only-class': 'off',
      'unicorn/no-nested-ternary': 'off',
      'unicorn/require-module-specifiers': 'off',

      '@typescript-eslint/no-extraneous-class': [
        'error',
        {
          allowStaticOnly: true,
        },
      ],

      'import-x/extensions': [
        'error',
        'always',
        {
          ignorePackages: true,
        },
      ],
    },
  },
  ...layers,
  {
    files: ['test/integration/**/*.ts'],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex: '/src/(?!(?:[^/]+/)?(?:client/)?index\\.js$)',
              message: 'An integration test imports the SDK from an entry point, as an application does.',
            },
          ],
        },
      ],
    },
  },
];
