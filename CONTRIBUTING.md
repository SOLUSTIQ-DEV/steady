# Contributing to Steady

Thank you for helping. Bug reports, documentation fixes and focused pull requests are all welcome.
By taking part you agree to the [Code of Conduct](CODE_OF_CONDUCT.md).

## Before you start

- **Bugs**: open an issue with the bug template. A failing test or a short script against
  `memoryStore()` is the fastest way to get a fix.
- **Features**: open an issue with the feature template first, so we can agree on the shape before
  you write code. Steady stays small on purpose; see "What Steady does not do" in
  [docs/comparison.md](docs/comparison.md).
- **Security problems**: do not open an issue. Follow [SECURITY.md](SECURITY.md).

## Development setup

Requirements: Node 20 or newer, pnpm, and Docker for the Postgres tests.

```sh
pnpm install
pnpm typecheck
pnpm test                      # unit, chaos and contract tests on the in-memory store
pnpm build                     # ESM + CJS + type definitions in dist/
```

Integration tests run against a real Postgres when `STEADY_TEST_DATABASE_URL` is set, and are
skipped otherwise:

```sh
sh scripts/test-db.sh          # starts postgres:16 on 127.0.0.1:55499 and prints the URL
export STEADY_TEST_DATABASE_URL=postgres://steady:steady@127.0.0.1:55499/steady_test
pnpm build && pnpm test        # build first: the static checks also scan dist/
sh scripts/test-db.sh stop
```

## Rules for changes

- **Every guarantee has a test.** A change to the engine or a store needs a test that fails
  without it. Store behaviour goes into the shared contract (`src/store/contract.ts`) so it runs
  on the memory store and on Postgres.
- **SQL**: one statement per store operation, values only as bound parameters, identifiers as
  constants. Every statement filters on the tenant. A static test enforces the parameter rule.
- **Schema**: `sql/steady.sql` must stay equal to `STEADY_SQL` and idempotent (`IF NOT EXISTS`);
  update `src/drizzle.ts` with it.
- **No runtime dependencies.** Drivers stay optional peer dependencies.
- **Security controls** described in [docs/security.md](docs/security.md) must not be weakened
  without discussion in an issue.
- **Public API**: every exported symbol has a TSDoc comment and an entry in
  [docs/api.md](docs/api.md). If you change the README example, change
  `src/readme-example.test.ts` in the same commit (a test compares them).
- **Writing**: English, plain words, no em dashes (a test scans the package).
- **Changelog**: add a line under "Unreleased" in [CHANGELOG.md](CHANGELOG.md).

## Pull requests

1. Fork, branch from `main`, keep the change focused.
2. Make sure `pnpm typecheck`, `pnpm test` and `pnpm build` pass, and run the Postgres tests if
   you touched a store, the engine or SQL.
3. Describe what changed and why, and link the issue.

We review for correctness first, then for size: a smaller change that solves the problem wins.

## Releases

Steady follows [semantic versioning](https://semver.org). Before 1.0, a minor version may contain
breaking changes; they are listed in the changelog.
