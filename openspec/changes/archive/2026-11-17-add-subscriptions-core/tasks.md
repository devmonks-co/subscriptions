## 0. Before you start

- [x] 0.1 The owner approves this proposal. (Table ownership is settled: design D13.)
- [x] 0.2 Each group below is one pull request into the integration branch `feat/core`, which
      merges into `main` when all groups are done (design D12). Each stands alone: it adds no
      dependency, table, type or export that nothing in the same pull request uses. One test
      per scenario, named after the scenario, written failing first. Every database test runs
      on both dialects (group 1). Per pull request: typecheck and lint, and the tests it
      touched; the whole suite once at the end (task 12.2).

Order and what can run at the same time: `design.md`, "Dependencies between task groups".

## 1. Workspace and the test harness for both dialects

- [x] 1.1 `packages/core/`: `package.json` (`@devmonks/subscriptions-core`, `better-auth` as a
      peer dependency, a `tsup` build to `dist`), `tsconfig.json`, and the root scripts
      `build`, `typecheck`, `lint` and `test` (Vitest). The test harness: Postgres 18 through
      testcontainers and SQLite through `better-sqlite3`, and a helper that runs one test file
      against each, given a Better Auth instance (design D12).
      **Tests:** new failing-first "The suite runs on Postgres and on SQLite" (spec
      `database-dialects`): a Better Auth instance with no plugin creates and reads a user on
      both.

## 2. Core schema, products and the writer

- [x] 2.1 The plugin `subscriptions({ products })` with six tables as Drizzle schemas for Postgres and SQLite (design D13):
      `product`, `product_entitlement`, `provider_product`, `purchase` (with `missing_since`, `checked_at` and
      `access_change_notified_at`), `billing_customer`, `purchase_event` (design D4), and their
      migrations per dialect. The plugin writes the declared products at start.
      **Tests:** new failing-first "Declared products written", "Product no longer declared",
      "Entitlement removed from a declared product" (spec `purchase-records`).
- [x] 2.2 The `NeutralPurchase` type and the writer (design D5): one conditional upsert per
      purchase, with its history lines in the same transaction or D1 `batch()`; the history
      types; the product read through `provider_product`; `access_ends_at` no later than `ended_at`;
      the grace-end rule; the customer link and the transfer.
      **Tests:** new failing-first "New purchase creates a row", "Same state twice writes
      nothing", "Renewal updates the same row", "Auto-renew turned off", "Ended row keeps access
      no later than its end", "Unmapped product mapped later", "Transfer to another customer",
      "Grace end kept by a later read", "Grace end dropped when the billing issue is over"
      (spec `purchase-records`).

## 3. The queue

- [x] 3.1 The `Provider` type with its required groups (`webhook`, `readState`), and the
      registry in `subscriptions({ providers })` that checks them (design D3). `readState`
      takes the event that caused the read as an optional second argument and answers `ok`,
      `unknown_customer` or `unavailable`; `account` comes from the adapter's options.
      **Tests:** new failing-first "Provider without a required group refused" (spec
      `provider-registry`).
- [x] 3.2 The `provider_event` table and its migration. The webhook route
      `POST /subscriptions/webhook/:provider`. The processing run (design D6): the 5-minute
      lease, `customersIn`, the customer's user, `readState`, the writer, the `2^attempts`
      minute backoff, `failed` after 6 attempts, `ignored`, `unknown_user`, and the 90-day
      prune. Processing is internal here; `sweep()` exposes it in group 5. All seven tables now
      exist.
      **Tests:** new failing-first "Same columns on both dialects" (spec `database-dialects`),
      "Valid event saved", "Wrong secret refused", "Duplicate webhook saved once", "Event for an
      unknown user", "Two workers take each event once", "Out-of-order webhook changes nothing",
      "Failing event tried again later", "Event failed after the last attempt", "Old events
      pruned" (spec `provider-events`).

## 4. Access, grants, the hook, `can`, the 403 and the 422

- [x] 4.1 The access rule and the user's entitlement list (one query on
      (`user_id`, `access_ends_at`)), and the `acceptSandbox` option it reads.
      **Tests:** new failing-first "Purchase gives access", "Expiry ends access", "Refund ends
      access", "One-time lifetime purchase", "Unmapped product gives no access and logs",
      "Entitlement from one of several products" (spec `entitlement-access`).
- [x] 4.2 The `canManage(user)` option, the grant and remove-grant routes under
      `/subscriptions/admin/*` (grant key values in design D4), and `hooks.onAccessChange`
      called by the writer.
      **Tests:** new failing-first "Admin grant", "Admin removes a grant", "Grant refused for a
      non-admin", "Access change calls the hook", "Renewal does not call the hook" (spec
      `entitlement-access`).
- [x] 4.3 The optional group types (`catalog`, `catalogAdmin`, `pricing`, `billing`,
      `describeManagement`), the capabilities derived from them, `can` on product and purchase
      rows with `reason` and `managedAt`, and the one action route this change ships,
      `setPrice`: 403 when `canManage` refuses, 422 `provider_action_not_supported` when the
      provider has no `pricing`, and the price stored after the provider's `setPrice` (design
      D8). Test fakes: one mirror provider, one drive provider.
      **Tests:** new failing-first "Capabilities of a mirror provider", "Capabilities of a drive
      provider" (spec `provider-registry`), "Product row of a mirror provider", "Product row of a
      drive provider", "Store subscription row for its user", "Web subscription row for its
      user", "Unsupported action refused with 422" (spec `entitlement-access`), "Price set for a
      provider that owns prices" (spec `product-catalog`).

## 5. Sync route and `sweep()`

- [x] 5.1 The sync route `POST /subscriptions/sync` for the signed-in user, 10 calls a minute
      (design D7).
      **Tests:** new failing-first "Sync right after a purchase", "Sync while signed out", "Too
      many syncs", "Provider unavailable on sync" (spec `purchase-sync`).
- [x] 5.2 The missing-row rule after every read, on `missing_since` with a gap; sandbox rows
      stored and given access only with `acceptSandbox`.
      **Tests:** new failing-first "Row missing for one read keeps access", "Row missing for the
      gap ends it", "Two empty reads close together keep access", "Row listed again clears the
      miss", "Failed read leaves rows
      alone", "Unknown customer leaves rows alone", "Sandbox refused where not allowed",
      "Sandbox accepted where allowed" (spec `purchase-sync`).
- [x] 5.3 `sweep()`: due events (group 3's processing), the prune, the customers of rows that are
      due (`checked_at`, a lead and the missing gap; options), `onAccessChange` for
      access ended by time with `access_change_notified_at`, and its counts.
      **Tests:** new failing-first "Sweep reads a due row", "Sweep leaves rows far from
      their end alone", "Sweep does not read a checked row again", "Sweep processes due events", "Sweep reports access ended
      by time", "One failing customer does not stop the sweep" (spec `purchase-sync`); new
      "Access ended by a write is not reported again", "Old ended rows are not reported"
      (spec `purchase-sync`), and "Each event is read with its own payload" (spec
      `provider-events`), from review.
      **Owner fixes (16 Nov 2026):** grants as in Elite Traders, the hook safe to call twice,
      `missing_since` with a gap, due reads with `checked_at`. **Tests:** new failing-first
      "Grant again extends the live grant", "Grant refused while the user pays", "Two writes at
      once leave the hook with the stored access" (spec `entitlement-access`), "Two empty reads
      close together keep access", "Sweep does not read a checked row again", "Late renewal is
      read again", "Missing row is read again after the window", "Unknown customer is not read on every
      sweep", "Unknown customer of a missing row is logged" (spec `purchase-sync`); new "Row checked after its end is not read again within the
      gap" (spec `purchase-sync`), for code written before it, so it passed when written; new "Grant with an end that has passed refused" (spec
      `entitlement-access`), for code written before it, so it passed when written.
      **Carried from group 4:** the start-up product write calls `onAccessChange`, and deletes
      the grant mapping of a product that is no longer a grant. **Tests:** new failing-first
      "Catalog change calls the hook" (spec `entitlement-access`), "Product no longer a grant"
      (spec `purchase-records`); new "Product row of a grant" (spec `entitlement-access`), for
      group 4's code, so it passed when written.
      **Owner fixes and clean-ups (17 Nov 2026):** an ended row keeps the earliest end of its
      period whatever the reason; one "end this row now" rule (a removed grant keeps an
      `access_ends_at` that has passed, and `sweep()` reports it); indexes for the hot queries;
      `onAccessChange(userId, accessNow)`; one due rule; only `sweep()` sets `checked_at` (a webhook or
      sync read sets nothing); the SQLite stores in the Postgres stores' style. **Tests:** new
      failing-first "Subscription without access read again writes nothing" (spec
      `purchase-records`), "Expired grant removed before the sweep is reported" (spec
      `entitlement-access`), "Removal racing an extension changes nothing" (spec
      `entitlement-access`, from review), "Same columns on both dialects" (spec `database-dialects`, new
      indexes); new "Grant for an unknown user refused" (spec `entitlement-access`), for code
      written before it, so it passed when written.

## 6. Catalog

- [x] 6.1 Catalog sync from `catalog.listProducts()` into `provider_product`, matched on the
      declared store identifiers (design D10); run in `sweep()` and once on an unknown provider
      product id.
      **Tests:** new failing-first "Catalog sync maps prod ids", "Listed product with no match
      skipped", "Unknown product id runs catalog sync", "Catalog sync calls the hook",
      "Unreadable catalog leaves mappings alone", "Store identifier declared twice refused",
      "Unknown product id does not sync the catalog again within the interval" (spec
      `product-catalog`); new "Provider without a catalog left alone" (spec `product-catalog`),
      which passed when written: nothing touches such a provider.
      **Owner additions (17 Nov 2026):** the billing issue stored on `purchase` and shown on the
      purchase row with `can.fixPayment` (design D8); one `readSchedule` option, the lead read
      once whatever its length (design D7); the due rows of a customer an event read in the same
      sweep stamped `checked_at`. **Tests:** new failing-first "Billing issue shown on the
      purchase row", "Billing issue cleared by a later read" (spec `entitlement-access`; "Store
      subscription row for its user" and "Web subscription row for its user" now also expect
      `fixPayment` false), "Same columns on both dialects" (spec `database-dialects`,
      `billing_issue`), "Lead setting used", "Long lead checks once", "Minimum gap setting used",
      "Maximum gap setting used", "Window setting used", "Missing gap setting used", "Read
      schedule settings refused when invalid" (spec `purchase-sync`), and "Sweep processes due
      events" extended with the stamp.

## 7. RevenueCat: the client and the subscription reader

- [x] 7.1 `packages/revenuecat/`: the vendored version 2 OpenAPI file with its date, types
      generated with `openapi-typescript`, the `openapi-fetch` client (timeout, paging,
      `unavailable`, `unknown_customer`), and `revenueCat({ account, projectId, apiKey,
    webhookAuth })` with `readState` for subscriptions, including the billing-issue flag
      (design D9). The Elite Traders spike fixtures become its first saved answers.
      **Tests:** new failing-first "Two pages of subscriptions", "RevenueCat unavailable",
      "Customer unknown to RevenueCat", "Purchase gives a store subscription", "Renewal keeps
      the subscription id", "Subscription without access ends", "Other stores left out", "Trial
      on a yearly plan" (spec `revenuecat-adapter`).

## 8. RevenueCat: one-time purchases

- [x] 8.1 `readState` also reads `.../purchases` (`owned`, `refunded`).
      **Tests:** new failing-first "Lifetime purchase", "Refunded one-time purchase", "Next page
      that repeats its cursor" (spec `revenuecat-adapter`), "Ended row read again writes nothing",
      "Earlier end from the provider is taken" (spec `purchase-records`).

## 9. RevenueCat: the webhook and store grace

- [x] 9.1 `webhook.verify` (constant-time compare of `Authorization`), `webhook.customersIn`
      (transfers and aliases), and the grace expiry taken from the event (owner decision 6,
      design D5). The field names are checked on the first real grace event.
      **Tests:** new failing-first "Right secret accepted", "Wrong secret rejected", "Transfer
      names both customers", "Aliases named once", "Grace from the webhook's expiry", "No grace
      without the webhook's expiry" (spec `revenuecat-adapter`).

## 10. RevenueCat: the catalog

- [x] 10.1 `catalog.listProducts()` from `GET /projects/{project_id}/products`, every page, and
      `describeManagement`.
      **Tests:** new failing-first "Products listed with store identifiers", "RevenueCat is a
      mirror provider", "Read stopped after 100 pages"; "Catalog unavailable" (written after
      the code) (spec `revenuecat-adapter`).

## 11. NMI: the interface skeleton

- [x] 11.1 `packages/nmi/`: `nmi(options)` with all six groups as stubs that throw "not built
      yet", channel `web` (design D11).
      **Tests:** new failing-first "NMI is a drive provider", "NMI stub says it is not built"
      (spec `nmi-adapter`).

**Note:** Mooncap's adoption needs a D1 store. D1 has no interactive transactions, so that store
is designed around `batch()` and gets a Miniflare run (design Risks). It is a separate change, not
a task of this one.

## 12. Docs and the full check

- [x] 12.1 `README.md`: how a project adds the built packages as a local path dependency,
      registers providers, declares products and their store identifiers, sets
      `acceptSandbox` and `canManage`, and calls `sweep()` from its scheduler.
      **Tests:** none, docs only.
      **Carried from group 10 (review of #13):** the catalog error names the HTTP status, or
      `timeout`, so a key without products read access (a `403`) is visible. **Tests:**
      "Catalog unavailable" now also expects `HTTP 429` in the message (spec
      `revenuecat-adapter`).
- [x] 12.2 The whole suite, on both dialects, once.
      **Tests:** the whole suite.

## 13. Elite Traders parity and packaging

Owner-approved (17 Nov 2026) from the comparison in the body of #16. The generic form goes into
the core; what only Elite Traders needs stays in Elite Traders.

- [x] 13.1 Admin reads (design D2, D8): `GET /subscriptions/admin/purchases` (filters and
      pages), `GET /subscriptions/admin/user-purchases` (one user's rows with their history) and
      `GET /subscriptions/admin/history` (the history log across users), for a caller that
      `canRead` or `canManage` accepts. The new plugin option `canRead(user)` reads and changes
      nothing. `purchase.created_at` orders the list; indexes for the new reads.
      **Tests:** new failing-first "Admin lists purchases with filters", "Admin pages through
      purchases", "Admin reads a user's purchases with their history", "Purchases of an
      unknown user refused", "Admin reads the history log", "Reader reads and changes nothing",
      "Admin reads refused without permission" (spec `entitlement-access`), "Same columns on
      both dialects" (spec `database-dialects`, new column and indexes).
- [x] 13.2 Grants from the server and their reasons (design D4): the server-only
      `auth.api.grantFromServer` and `auth.api.removeGrantFromServer` take an `actorId`, with
      the same rules as the routes; `reason` is required on every grant and removal; a removed
      grant ends with `end_reason` `admin`.
      **Tests:** new failing-first "Grant without a reason refused", "Removal without a reason
      refused", "Grant from the server", "Grant removed from the server" (spec
      `entitlement-access`); the other grant tests now send a reason, and "Admin removes a
      grant" expects the reason and `admin`.
- [x] 13.3 End reasons (design D5, D9): `cancelled`, `billing_error`, `plan_changed` and
      `admin` beside `expired` and `refund`; an ended row keeps the reason of its earliest end.
      RevenueCat maps them from the subscription's `status` and `auto_renewal_status`, and from
      the `expiration_reason` or `cancel_reason` of the event that names the subscription.
      **Tests:** new failing-first "Ended row keeps its end reason" (spec `purchase-records`),
      "Ended with no known reason", "Ended in billing retry", "Ended for a product change", "End
      reason from the expiration event", "Refund named by the cancellation event", "Event of
      another subscription leaves the reason alone" (spec `revenuecat-adapter`); "Subscription
      without access ends" now expects `cancelled` (its saved answer does not renew).
- [x] 13.4 History lines that had no test.
      **Tests:** new "Plan change writes its line", "Ended row given access again is restored",
      "Grace start writes its line" (spec `purchase-records`), for code written before them, so
      they passed when written.
- [x] 13.5 A deleted user's data (design D2): Better Auth's user-deletion hook deletes the
      user's purchases, the history lines that name the user or belong to those purchases, and
      the user's customer links.
      **Tests:** new failing-first "Deleted user's purchase data removed" (spec
      `purchase-records`).
- [x] 13.6 Failed events (design D6): `provider_event.last_error` holds the message of the
      latest failed attempt; an event whose provider is not registered is set `failed` at once.
      **Tests:** new failing-first "Failed attempt keeps its error", "Event of an unregistered
      provider failed at once", "Same columns on both dialects" (spec `database-dialects`,
      `last_error`), "One failing event does not stop the others" (spec `provider-events`; it
      failed first only on its `last_error`: the rest was in the code).
- [x] 13.7 Packaging (design D1, owner: vendored packs): `bun run pack` writes
      `dist-packs/core.tgz`, `revenuecat.tgz` and `nmi.tgz`; `better-auth`, `drizzle-orm` and
      `zod` are peers of the core; the core is the adapters' dev dependency and optional peer.
      `README.md`: the vendored setup, and the four nits of the #16 review.
      **Tests:** none, packaging and docs; proved in a throwaway project (install, strict
      typecheck, a production install of a copy of it, the routes under Node, one copy of
      `better-auth` and `drizzle-orm`).

This change is archived in the pull request that completes it (`openspec archive
add-subscriptions-core -y`).
