# subscriptions

One shared core for paid access (a Better Auth plugin) plus one adapter per payment provider
(RevenueCat, Paddle, NMI). Projects copy the packed packages into their own repository
(`bun run pack`); nothing is published to npm. The guides for users are in `docs/`. The specs are in `openspec/specs/`; the design
is in `openspec/changes/archive/2026-11-17-add-subscriptions-core/`.

## Commands

Bun 1.4 is the package manager, Node 22 the runtime. Docker must be running for the tests
(Postgres 18 through testcontainers; SQLite runs in memory).

- `bun install`
- `bun run build`, `bun run typecheck`, `bun run lint`, `bun run test`
- `bun run pack`: the four packages as `dist-packs/*.tgz` for projects to vendor

## Rules that matter most

- Every database test runs on Postgres and on SQLite through `describeEachDialect`
  (`packages/core/test/support/`). Never write a test for one dialect only.
- Each spec scenario is exactly one test, named after the scenario.
- Nothing unused: no dependency, export or file that nothing imports yet.
- Never weaken a lint rule, test, or timeout to get green.
- Migrations are edited in place only until a database has applied them; after the first deploy,
  only add new migrations.

## How work moves

Small changes go into `main` as one pull request; features go piece by piece into an integration
branch `feat/<name>`, which goes into `main` at the end. The rules: `.claude/rules/flow.md`.

## Checks

The check runs in Claude's cloud on every pull request event and posts a comment
`Claude CI (light|full): PASS|FAIL <sha>`; that comment is the merge gate. By hand:
`bash scripts/ci-report.sh light` or `bash scripts/ci-report.sh full`.
