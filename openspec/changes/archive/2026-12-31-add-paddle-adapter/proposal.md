## Why

Products sold from Bangladesh cannot use Stripe or Lemon Squeezy. Paddle can be used: it is the
merchant of record (it is the seller and handles sales tax), and Bangladesh is not on its
[unsupported list](https://www.paddle.com/help/start/intro-to-paddle/which-countries-are-supported-by-paddle)
(read 21 Dec 2026). The first user is Sixpence (Hono on Cloudflare Workers, D1, Better Auth):
monthly and yearly web subscriptions. Its mobile apps later use the RevenueCat adapter beside
Paddle, so one user may hold rows from both.

## What Changes

- **A new package, `packages/paddle`** (`@devmonks/subscriptions-paddle`), with `paddle(...)`: a
  drive provider with the `webhook`, `readState`, `catalog` and `billing` groups, and a link to
  Paddle's customer portal. It uses `fetch` and Web Crypto only, so it runs on Workers.
- **The core gets its first billing routes**, neutral, so NMI can use them: `checkout`,
  `cancel`, `change-product` and `manage`. The arguments and results of `billing` are now typed.
- **A guard against paying twice:** checkout is refused while the user already pays for the same
  access through any provider.
- **A customer is tied to its user at checkout**, before any payment, and is never taken from
  another user.
- **Purchase rows:** `can.manageOnWeb` is new, `can.fixPayment` also covers web rows, and
  `can.changePlan` becomes false for a row that is cancelled or has a failing payment.

One migration (`0001`): the table `sync_limit` and the purchase columns `price_amount` and
`price_currency`.

Found while building Sixpence (issue #32): the product list is written only when it changed; the
sync limit is kept in the database; price and product events reach the project through
`onCatalogChange`; the catalog read carries each price's amount, currency, interval and status; a
purchase row carries what its subscriber pays.

### Out of scope

- `pricing` and `catalogAdmin`: prices and products are made in Paddle's dashboard.
- One-time purchases, quantities, add-ons, discounts, invoices, and pausing from our API.
- A price preview before a plan change, and undoing a cancel (design, questions 3 and 7).
- Sixpence's own screens and its checkout page: a change in its own repository.
- The NMI build.

## Capabilities

### New Capabilities

- `web-billing`: the core's checkout, cancel, change and manage routes, and the guard.
- `paddle-adapter`: the Paddle client, webhook check, state mapping, catalog and billing.

### Modified Capabilities

- `provider-registry`: `billing` has typed arguments and results; the optional `managementLink`.
- `entitlement-access`: `can` on web rows, and the refusals of the new routes.
- `purchase-records`: the link made at checkout, the double-payment warning, what counts as
  grace, when the declared products are written, and the price on a row.
- `purchase-sync`: the sync limit holds across plugin instances.
- `provider-events`: a catalog change reaches the project at once.
- `database-dialects`: the new table and columns.

## Impact

- **Code:** `packages/paddle/` (new); in `packages/core/src`: `provider.ts`, `can.ts`,
  `writer.ts`, `plugin.ts`, a new routes file, and one new query in the three stores.
- **Existing projects:** RevenueCat-only projects see one new field, `can.manageOnWeb`, always
  false for them.
- **Dependencies:** `openapi-fetch`, as in the RevenueCat adapter. Not Paddle's SDK.
- **Packaging:** `bun run pack` also writes `paddle.tgz`; the README gets a Paddle section.
- **The owner sets up:** a Paddle sandbox account, later a live one with an approved website.
