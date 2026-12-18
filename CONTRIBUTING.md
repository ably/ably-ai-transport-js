# Contributing

## Prerequisites

This repository uses [pnpm](https://pnpm.io/) as its package manager. The exact version is pinned in `package.json` via the `packageManager` field. The simplest way to pick it up is via [Corepack](https://nodejs.org/api/corepack.html), which ships with Node:

```shell
corepack enable
```

After that, `pnpm` is available on your `PATH` and `pnpm install` will use the pinned version automatically. `npm install` is rejected by `devEngines.packageManager` to keep everyone on the same lockfile.

## How to contribute

1. Fork it
2. Create your feature branch (`git checkout -b my-new-feature`)
3. Commit your changes (`git commit -am 'Add some feature'`)
4. Ensure you have added suitable tests and the test suite is passing (`pnpm test`)
5. Push the branch (`git push origin my-new-feature`)
6. Create a new Pull Request

## Running the test suite

To run the unit tests:

```shell
pnpm test
```

To run the integration tests (no credentials needed by default — a sandbox app is provisioned automatically):

```shell
pnpm run test:integration
```

To run them against another environment, set `VITE_ABLY_ENV`:

| `VITE_ABLY_ENV`       | Behaviour                                      | API key required?            |
| --------------------- | ---------------------------------------------- | ---------------------------- |
| _(unset)_ / `sandbox` | Provisions a sandbox app automatically         | No                           |
| `local`               | Connects to `local-rest.ably.io:8081` (no TLS) | Yes, set `VITE_ABLY_API_KEY` |
| `production`          | Connects to production Ably                    | Yes, set `VITE_ABLY_API_KEY` |

Independently, `ABLY_LOCAL_SANDBOX_URL` (e.g. `http://localhost:9010`) points app provisioning at a local sandbox, a provisioner fronting a local Ably-compatible server, instead of the cloud: the global setup (`test/helper/test-setup.ts`) provisions the app through its `POST /apps`, and clients connect to the server it reports. It takes precedence over `VITE_ABLY_ENV`.

## Building

```shell
pnpm run build          # Build all entry points
pnpm run build:core     # Build core entry point only
pnpm run build:vercel   # Build vercel entry point only
pnpm run build:openai   # Build openai entry point only
pnpm run build:ag-ui    # Build ag-ui entry point only
pnpm run build:ag-ui-client # Build ag-ui/client entry point only
pnpm run build:tanstack     # Build tanstack entry point only
pnpm run build:anthropic # Build anthropic entry point only
pnpm run build:cdn      # Build the CDN bundle
```

The build uses Vite library mode producing ESM + UMD/CJS bundles with `.d.ts` declarations and sourcemaps in `dist/`. `build:cdn` is separate from `build`, so the npm package doesn't ship the CDN bundle: it writes a UMD bundle of the core entry point to `dist/cdn/`, which `publish.cdn.yml` deploys.

## Formatting and linting

This repository uses Prettier and ESLint for formatting and linting respectively. The rules are enforced in CI, so please make sure you run the checks before pushing your code:

```shell
pnpm run format:check   # Check for formatting errors
pnpm run lint           # Check for linting errors
pnpm run lint:fix       # Check for linting errors and fix
pnpm run typecheck      # Type check
pnpm run precommit      # Run all checks (format, lint, typecheck)
```

## Release process (Claude Code)

1. Ensure tests pass in CI on `main` and all work intended for this release has landed.
2. Run `/release patch|minor|major` in Claude Code. This creates the release branch, bumps the version in `package.json`, invokes the `/changelog` skill to populate `CHANGELOG.md` with merged PRs since the last tag, commits, and opens the release PR. Those two files are the whole release commit.
3. Review the `### What's Changed` entries in [CHANGELOG.md](./CHANGELOG.md) and adjust if needed.
4. Get the PR reviewed and merge it to `main`.
5. Create a [GitHub release](https://docs.github.com/en/repositories/releasing-projects-on-github/managing-releases-in-a-repository#creating-a-release):
   - Tag: use the version without a `v` prefix (e.g., `0.0.1`).
   - Release title: use a `v` prefix (e.g., `v0.0.1`).
   - Use the "Generate release notes" button to populate the description and edit as needed.
6. Verify the npm publish workflow (`release.yml`) and the CDN publish workflow (`publish.cdn.yml`) both complete successfully.
7. Update the [Ably Changelog](https://changelog.ably.com/) (via [Headway](https://headwayapp.co/)) with the release notes.

## Release process (manual)

1. Ensure tests pass in CI on `main`.
2. Create a new branch for the release (e.g., `release/0.0.1`).
3. Choose the new version following [Semantic Versioning](https://semver.org/) (M.m.p):
   - Major: breaking changes requiring action from consumers.
   - Minor: new functionality or features.
   - Patch: bug fixes requiring no action from consumers.
4. Add a version commit touching only these two files:
   1. Update the `version` field in `package.json`.
   2. Update `CHANGELOG.md` with customer-affecting changes since the last release.

   No lockfile changes: `pnpm-lock.yaml` does not record the package's own version.

5. Open a PR, get it reviewed and merged to `main`.
6. Create a [GitHub release](https://docs.github.com/en/repositories/releasing-projects-on-github/managing-releases-in-a-repository#creating-a-release):
   - Tag: use the version without a `v` prefix (e.g., `0.0.1`).
   - Release title: use a `v` prefix (e.g., `v0.0.1`).
   - Use the "Generate release notes" button to populate the description and edit as needed.
7. Verify the npm publish workflow (`release.yml`) and the CDN publish workflow (`publish.cdn.yml`) both complete successfully.
8. Update the [Ably Changelog](https://changelog.ably.com/) (via [Headway](https://headwayapp.co/)) with the release notes.
