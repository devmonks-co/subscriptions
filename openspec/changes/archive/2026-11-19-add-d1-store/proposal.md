## Why

Mooncap runs on Cloudflare Workers with D1, which the core does not support: D1 has no interactive transactions, so the SQLite store cannot run there (design of `add-subscriptions-core`, Risks). The change is one capability with a larger test run than `light` usually allows (D1 is the same SQL as SQLite; only the atomic writes differ), so it goes as one pull request into `main`.

## What Changes

- `subscriptions({ db })` accepts a Drizzle D1 handle (`drizzle-orm/d1`). Every write the store interface runs "in one transaction" is one `db.batch([...])` of guarded statements; the SQLite schema and migrations are reused.
- The `@devmonks/subscriptions-core/d1` entry exports the SQLite tables, the purchase-to-product join and the access condition, for a host's own queries.
- The suite runs on D1 too, on Miniflare's local D1.

## Capability

database-dialects
