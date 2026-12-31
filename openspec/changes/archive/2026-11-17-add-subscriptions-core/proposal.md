## Why

Three projects need paid access: Elite Traders, Evening Pages and Mooncap. Elite Traders and
Evening Pages each built the same RevenueCat sync on their own, and Mooncap is about to build a
third copy. The Elite Traders version also cannot take a new provider without migrations: it
has 4 Postgres enums, a fixed "Pro" tier, and the provider mixed with the store.

This change builds one shared core for paid access, plus one small adapter per payment
provider. A project adds a provider by writing an adapter and catalog entries. It never changes
the tables or the core.

The source is the design page "Reusable Subscriptions Core" (16 Nov 2026), approved in
principle by the owner, with the owner's six decisions of 16 Nov 2026. This change is step 1 to
4 of its plan: the proposal, the core package, the RevenueCat adapter, and the NMI adapter
interface. Moving Elite Traders onto it is step 5, a separate change in `et-backend`.

**No milestone.** This repository is not part of one product. The work delays Elite Traders'
store payments (M-3) by its size; the design page guesses 1.5 to 2 days of agent work for this
change.

## What Changes

- **A Bun workspace** with three packages: `packages/core`, `packages/revenuecat` and
  `packages/nmi`. Projects vendor the packed packages. Nothing is published to npm.
- **`packages/core`, a Better Auth plugin**
  `subscriptions({ providers, products, hooks, acceptSandbox, canManage, canRead })`:
  - seven tables whose column types work on Postgres and on SQLite/D1 (a store for Postgres and
    for SQLite; a D1 store is a later change): `product`, `product_entitlement`,
    `provider_product`, `purchase`, `billing_customer`, `purchase_event`, `provider_event`;
  - one writer that saves only changes, with an append-only history (`purchase_event`);
  - a webhook route per provider that saves raw events to `provider_event`, a durable queue
    with retries, leased by `UPDATE … RETURNING` (no `FOR UPDATE`, no `SKIP LOCKED`);
  - the access check: one rule on `access_ends_at`;
  - the provider registry and capabilities derived from the groups each adapter implements;
  - the `can` object on every row the API returns, and 422 `provider_action_not_supported`
    when a provider cannot do an action;
  - the sync route, the `sweep()` function the project's scheduler calls, and catalog sync;
  - admin grants, stored as normal `purchase` rows of kind `grant`, also callable from the
    server for a project's command line;
  - admin reads: every user's purchases, one user's rows with their history, and the history
    log;
  - a deleted Better Auth user's purchase data deleted with the user;
  - the `onAccessChange` hook.
- **`packages/revenuecat`, a mirror adapter:** a client generated from RevenueCat's official
  version 2 OpenAPI spec; subscriptions and one-time purchases; the catalog from
  `GET /projects/{project_id}/products`; the webhook secret check; transfers and aliases.
- **`packages/nmi`, the interface only:** which groups the NMI adapter implements (all of
  them, as a drive provider), with every method a stub. The NMI build is a later change.

### Out of scope

- Usage-based billing, seats, proration and tax: these stay inside the provider.
- A separate entitlement-grant table: a second write path that can drift from `purchase`.
- Better Auth UI billing views: a partial adapter later, if a web settings page needs it.
- A `transaction` table (money records), later.
- RevenueCat `catalogAdmin` (its API allows it; not in v1).
- Bridges to the official Stripe, Dodo and Polar Better Auth plugins, when a project needs one.
- The NMI adapter itself (checkout, cancel, plan change, webhooks, prices).
- Store prices in our database. They differ per country and are set in App Store Connect and
  Play Console; the app shows the local price from the RevenueCat SDK.
- Each project's own screens: admin, paywall, and what each entitlement unlocks.
- Moving Elite Traders, Evening Pages or Mooncap onto the core. Each is a separate change in
  its own repository.
- Publishing to npm.

## Capabilities

### New Capabilities

- `database-dialects`: the seven tables on Postgres and SQLite/D1, and one test suite that
  runs on both.
- `purchase-records`: the declared products, the writer, its history and the customer link.
- `provider-registry`: the provider interface, its required and optional groups, and the
  capabilities derived from them.
- `provider-events`: the webhook route per provider and the `provider_event` queue.
- `entitlement-access`: the access check, admin grants, the `onAccessChange` hook, the `can`
  object and the 422 refusal.
- `purchase-sync`: the sync route, `sweep()`, the missing-row rule (a time gap) and the
  sandbox rule.
- `product-catalog`: catalog sync from a provider's product list into `provider_product`.
- `revenuecat-adapter`: the RevenueCat client, reader, webhook and catalog.
- `nmi-adapter`: the NMI adapter's groups, as stubs.

### Modified Capabilities

None. This repository has no specs yet.

## Impact

- **New code:** `package.json` scripts, `packages/core/`, `packages/revenuecat/`,
  `packages/nmi/`, the shared test harness, and the vendored RevenueCat OpenAPI file.
- **Migrations:** the seven tables, generated per dialect by `drizzle-kit` from the core's
  Drizzle schemas (design D13). No live
  data exists anywhere yet.
- **Dependencies:** `better-auth` (peer), `tsup`, Vitest, testcontainers (Postgres 18),
  `better-sqlite3`, `openapi-typescript`, `openapi-fetch`, `drizzle-orm` and `drizzle-kit`
  (design D13).
- **Projects:** none change in this change. Each vendors the packed packages in its own change.
- **Outside accounts:** none new. The RevenueCat staging key already has read access to
  products (owner decision 3).
