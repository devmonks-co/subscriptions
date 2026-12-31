## Context

The source is the design page "Reusable Subscriptions Core" (16 Nov 2026). This change follows
it. Where the page is silent, this design keeps the smallest choice and lists it under "Open
questions".

What exists today:

| Project       | What it has                                                                                                                                                                                                                              |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Elite Traders | `feat/payments` (not in `dev`): one writer `applySubscriptionStates`, a `provider_event` queue, a RevenueCat reader, webhook, sync call and daily check. Postgres only: 4 enums, `FOR UPDATE` in the writer, `SKIP LOCKED` in the queue. |
| Evening Pages | A RevenueCat reconcile on Cloudflare Workers (`apps/api/src/lib/reconcile.ts`): subscriptions and one-time purchases, products mapped by `GET /products`, `TRANSFER` handling, failure rules.                                            |
| Mooncap       | Cloudflare Workers, D1 (SQLite), Drizzle. RevenueCat planned, one entitlement `plus`, a 7-day trial on the yearly plan only.                                                                                                             |

What no outside option gives (page, "What exists today"): RevenueCat has an official version 2
OpenAPI spec but nothing writes its state into our database. Better Auth's Stripe, Polar, Creem
and Dodo plugins each have their own table and are web checkout only. Better Auth UI's
`BillingAdapter` is UI level. Autumn, convex-revenuecat and Better Billing are hosted,
Convex-only or Stripe-only.

**Better Auth, checked in `better-auth` 1.7.4 (`@better-auth/core` types):** a plugin's
`schema` has the field types `string`, `number`, `boolean`, `date` and `json`, and table-level
`indexes` that may span several fields and be `unique`. So the seven tables, their compound
unique keys, and JSON as `jsonb` or text, can be declared once for every dialect. The adapter
has `create`, `findOne`, `findMany`, `update`, `updateMany`, `delete`, `count`, `consumeOne`,
`incrementOne` and `transaction`. It has no upsert. `incrementOne` is an atomic update whose
`where` is both the selector and the guard; it returns the row or null, but its own comment says
"A non-null result alone does not establish exclusive ownership of the row." `transaction` runs
the steps one after another when the database has no transactions (D1). Better Auth's migrator
(`better-auth/dist/db/get-migration.mjs`) gives every table it creates a text `id` primary key,
and maps `date` to `timestamptz` on Postgres and `date` on SQLite. So the page's conditional
upsert and `UPDATE … RETURNING` lease are not in Better Auth's adapter (so D13: the core owns
its tables).

## Goals / Non-Goals

**Goals**

- A project adds a provider by writing an adapter and catalog entries, never by changing the
  tables or the core.
- One access rule, on one column, for subscriptions, one-time purchases and admin grants.
- Duplicate, missing and out-of-order webhooks change nothing wrong.
- The same code and the same tests run on Postgres and on SQLite. D1 is its own later change
  (Risks).
- The admin and the apps learn what they may do from `can`, never from a provider name.

**Non-Goals**

- No state built from a webhook body. No money records. No store prices. No screens.
- No project moves onto the core in this change.

## Decisions

### D1. Three packages in one Bun workspace

`packages/core` (`@devmonks/subscriptions-core`), `packages/revenuecat`
(`@devmonks/subscriptions-revenuecat`) and `packages/nmi` (`@devmonks/subscriptions-nmi`).
The adapters depend on the core's types only. `better-auth` is a peer dependency of the core.
Projects vendor the packed packages; nothing is published to npm (owner decision 1).

**Vendored packs** (owner, 17 Nov 2026): `bun run pack` builds the three packages and packs them
as `dist-packs/core.tgz`, `revenuecat.tgz` and `nmi.tgz`; `bun pm pack` writes the core's real
version where a manifest says `workspace:*`. A project commits the files to its own repository
(`vendor/subscriptions-core/`) and depends on `file:` to each, so its CI and its Docker build need
nothing outside the project. `better-auth`, `drizzle-orm` and `zod` are peer dependencies of the
core (the adapters import neither), supplied by the project, so it installs one copy of each.
The core is the adapters' dev dependency (`workspace:*`) and an *optional* peer of theirs: Bun
1.4 looks a required peer up in the npm registry (a `404`) even when the project installs the
core from its `.tgz`, and the adapters import only the core's types while the project depends on
the core itself. Checked on 17 Nov 2026 in a throwaway project: install, a strict typecheck, and
a production install of a copy of the project (`bun install --production --frozen-lockfile`)
whose Node run used the plugin, both adapters and the routes, with one `better-auth` and one
`drizzle-orm` in `node_modules`. Once a second project adopts the packages, publish them to a
private registry instead.

### D2. The core is a Better Auth plugin

```ts
subscriptions({
  providers: [revenueCat(opts), nmi(opts)],
  products,
  hooks,
  acceptSandbox,
  canManage,
  canRead, // optional: who may read every user's purchases and history (D8)
  readSchedule, // optional: when sweep() reads a row (D7)
});
```

The plugin mounts the routes, links purchases to Better Auth's users and sessions, and exports
`sweep()`. The core holds its own tables and runs its own queries (D13). The project
supplies the catalog (`products`), the scheduler that calls `sweep()` (BullMQ in Elite
Traders, a Workers cron in Mooncap), the hooks (`onAccessChange`: chat role, emails,
analytics), `canManage(user)`, `canRead(user)` and its own screens.

- **Routes** under Better Auth's base path: `POST /subscriptions/sync` (10 calls a minute per
  user), `POST /subscriptions/webhook/:provider`, and the admin routes under
  `/subscriptions/admin/*` (grants, `setPrice` and the reads of D8). Grants and removals are
  also server-only calls with an actor id (`grantFromServer`, `removeGrantFromServer`), for a
  project's command-line scripts.
- **A deleted user** (owner, 17 Nov 2026): the plugin adds Better Auth's user-deletion hook
  (`databaseHooks.user.delete.after`, kept beside the project's own hooks), which deletes the
  user's purchases, the history lines that name the user or belong to those purchases, and the
  user's customer links, in one transaction.
- **Products** are written at plugin start: an idempotent upsert from the project's
  declaration. A product no longer declared becomes `active` false.
- **Packaging:** each package builds to `dist` with `tsup`, packed with its migrations (D1).
  Projects load the built `dist` from the vendored pack, so they need no TypeScript path
  settings.

### D3. The provider interface

```ts
interface Provider {
  id: string;
  account: string; // from the adapter's options
  // required: every provider
  webhook: { verify(request); eventId(event); customersIn(event) }; // which event, who changed
  readState(
    customer,
    event?,
  ): Promise<
    | { status: "ok"; purchases: NeutralPurchase[] }
    | { status: "unknown_customer" }
    | { status: "unavailable" }
  >; // what is true now

  // optional groups: a provider implements only what it can really do
  catalog?: { listProducts() }; // read its products
  catalogAdmin?: { createProduct; updateProduct; archiveProduct };
  pricing?: { setPrice(productId, amount, currency) }; // we own the price
  billing?: { checkout; cancel; changeProduct }; // we start and stop payments
  describeManagement?(product): { reason; managedAt }; // for `can` (D8)
}
```

The page writes `readState(customer): Promise<NeutralPurchase[]>`. The three answers are
needed by the missing-row rule (D7), and `account` by the row key. `event` is the webhook that
caused the read, if any (store grace, D5).

| Group                   | RevenueCat                            | NMI                              |
| ----------------------- | ------------------------------------- | -------------------------------- |
| `webhook` + `readState` | yes                                   | yes                              |
| `catalog.listProducts`  | yes, `GET /v2/projects/{id}/products` | yes, recurring plans (to verify) |
| `catalogAdmin`          | the API allows it; not in v1          | yes, web plans made in admin     |
| `pricing.setPrice`      | no: the stores own prices             | yes                              |
| `billing`               | no: the phone buys and cancels        | yes                              |

**One rule for every provider:** no adapter applies webhook events one by one. The event names
the customer, and the core copies that customer's current state from `readState`. The adapter
may read details of the event for that read (RevenueCat: the grace expiry and the end reason,
D9), never whether there is access.
Capabilities are derived from the implemented groups.

### D4. The data model: seven tables, dialect-neutral

The page's tables (spec `database-dialects`). Ids are text, no enums (values are checked in
code), JSON is `jsonb` on Postgres and text on SQLite, instants are timestamps. Every table has
a text `id`; `product_entitlement`'s pair is a unique index beside it. `purchase` gains four
columns the page does not show: `billing_issue` (false by default; the provider's fact, D8),
`missing_since` (null; D7), `access_change_notified_at` (null; D7) and `checked_at` (null; D7), and a partial unique index on (`user_id`,
`external_product_id`) for grants that are not ended. Beyond the keys, indexes serve the hot
queries (spec `database-dialects`): the access rule on (`user_id`, `access_ends_at`); `sweep()`'s
due rows (partial, on rows not ended or missing); its claim of access ended by time (partial, on
rows not reported yet, so the index does not grow with every row that ever ended); the event
lease (partial, `pending`) and prune; and a customer's and a user's rows.

How the tables are filled:

- **Products and entitlements** are declared in each project's code and written at plugin
  start. Admin grants use a product such as `admin_pro`, kind `grant`.
- **RevenueCat mappings** are synced from `GET /v2/projects/{id}/products`, so `prod…` ids are
  never copied by hand.
- **Web (NMI) prices** are edited in admin, in `provider_product` (owner decision 4).
- **Store prices are never stored.**
- **Access to entitlement X:** the user has a `purchase` whose product gives X and whose
  `access_ends_at` is in the future or null. Where `acceptSandbox` is false, sandbox rows give
  no access.
- **Grant rows** have provider `admin`, channel `admin`, account `default`, environment
  `production`, `external_product_id` the product's key, and `external_id` equal to the row's
  own `id`. At plugin start the core maps each grant product in `provider_product` (`admin`,
  `default`, its key), so grants reach their product the same way as every other row. As in
  Elite Traders (owner, 16 Nov 2026): a user has at most one grant of a product that is not
  ended; giving it again sets that row's end and writes another `granted` line; a grant is
  refused with 409 while a paid purchase gives the product's entitlements. Every grant and
  removal needs a reason (owner, 17 Nov 2026); a removed grant ends with `end_reason` `admin`.
- **End reasons** (owner, 17 Nov 2026): `expired`, `refund`, `cancelled`, `billing_error`,
  `plan_changed` and `admin`, each mapped from what the provider reports (RevenueCat: D9). Elite
  Traders' `chargeback` is left out (RevenueCat reports none), and so is `account_deleted`: a
  deleted user's rows are deleted (D2), so nothing would carry it.
- **No product column on `purchase`** (owner, 16 Nov 2026): a row's product is the one
  `provider_product` maps (`provider`, `account`, `external_product_id`) to, read at query time,
  so a row gives access as soon as its mapping exists. `purchase.kind` stays the provider's
  fact; the writer warns when it differs from the mapped product's kind.
  `scheduled_external_product_id` holds the provider's product id the row moves to.

What changes from Elite Traders' model, and why (from the page):

| Elite Traders today                                 | Core                                               | Why                                                    |
| --------------------------------------------------- | -------------------------------------------------- | ------------------------------------------------------ |
| 4 Postgres enums                                    | text, checked in code                              | A new provider needs no migration; SQLite has no enums |
| `source = app_store \| play_store \| nmi \| manual` | `provider` + `channel`                             | Test Store purchases were saved as `app_store`         |
| The Pro rule reads status, period end and grace end | `access_ends_at`                                   | One rule, indexable, works for one-time purchases      |
| `cancelledAt` + status `cancelled` + will-renew     | `will_renew`                                       | The same fact was stored three ways                    |
| `plan` enum + a list of yearly product ids          | `product` tables, RevenueCat ids synced            | Lifetime, items and any interval                       |
| A price on each row (0 for the stores)              | `provider_product` price for web only              | A stored 0 is false data                               |
| Admin Pro as a `manual-<userId>` fake subscription  | a `grant` row with its own id                      | No fake ids; the same access rule                      |
| `pendingPlan` (NMI only)                            | `scheduled_external_product_id` + `scheduled_at`   | Generic for every drive provider                       |
| Key `(source, external_id)`                         | + `account` + `environment`                        | Staging and production projects cannot collide         |
| `FOR UPDATE` / `SKIP LOCKED`                        | conditional upsert; `UPDATE … RETURNING` lease     | Runs on SQLite, later on D1                            |
| The daily check reads every paying member           | `sweep()` reads only rows that are due              | Cost no longer grows with revenue                      |
| No trial field                                      | `trial_ends_at`                                    | Mooncap sells a 7-day trial                            |

### D5. The writer: a conditional upsert, no row locks

The writer saves each neutral purchase with one conditional upsert on the unique key
(`INSERT … ON CONFLICT (…) DO UPDATE … WHERE` a value differs, `RETURNING`), which Postgres
and SQLite both have. Nothing changed: no row comes back and no history line is written.

- **Row and history together.** The row write and its history lines go in one transaction, on
  Postgres and on SQLite alike: the upsert's `RETURNING` says whether it changed the row, and the
  lines are inserted only then. A D1 store needs another form (Risks).
- **History types:** `started`, `renewed`, `plan_changed`, `cancelled`, `uncancelled`,
  `grace_started`, `expired`, `refunded`, `revoked`, `granted`, `transferred`, `restored`. One
  write can add several lines, in the order the changes happened.
- **Store grace** (owner decision 6). When a webhook carries a grace expiry, the adapter
  answers it as `access_ends_at`, and the writer saves it. A later read without grace
  information never lowers `access_ends_at` below a stored grace end while the provider still
  reports a billing issue.
- **One end per billing period.** An ended row read again as ended in the same period keeps
  the earliest `ended_at` seen and that end's reason, so a provider that ends a row at the read's
  time (RevenueCat, a subscription without access) writes nothing on the next read, and a reason
  only a webhook carried survives the reads after it. A webhook's reason read after another read
  already ended the row is not taken.
- **Ending a row now** (a missed row, a removed grant) is one rule: `ended_at` now,
  `access_ends_at` now unless it is already earlier, and `access_change_notified_at` set only when
  the row gave access until then. The writer uses the same "this write ends access" test, so a
  row whose access had already passed is still reported by `sweep()`.
- The writer also checks the mapping in `provider_product` (a warning when there is none, or
  when its kind differs), keeps `access_ends_at` no later than `ended_at`, moves
  `billing_customer` and the row on a transfer, and calls `onAccessChange(userId, accessNow)`
  when the user's entitlement set changed.

### D6. The queue: `provider_event` with an `UPDATE … RETURNING` lease

The webhook route saves the body, parsed as JSON, and answers `200`. Processing leases due events with one
`UPDATE … RETURNING`: its outer `WHERE` repeats `status = 'pending' AND next_attempt_at <= now`
(not only `id IN (subquery)`), it adds 1 to `attempts` and pushes `next_attempt_at` 5 minutes
forward (the lease). A row that one statement updated no longer matches the other's `WHERE`,
so only one run gets it back. A crashed run's event is due again when the lease runs out.

- **Numbers:** 6 attempts; after a failure, `next_attempt_at` is now plus `2^attempts` minutes;
  pruned after 90 days.
- **Statuses:** `pending`, `processed`, `failed`, `ignored` (the event names no customer) and
  `unknown_user` (no named customer maps to a user).
- **Errors** (owner, 17 Nov 2026): `last_error` holds the message of the latest failed attempt.
  An event whose provider is no longer registered is set `failed` at once, as no later attempt
  can do better; one failing event never stops the others.
- **A never-seen customer** maps to the user whose id equals the customer id (the provider's
  app user id). A drive provider's customer is linked at checkout, in the NMI change.

### D7. Sync route, `sweep()`, and the missing-row rule

- **Sync route:** the signed-in user's customers are read now; the app calls it after a purchase
  and after a restore.
- **`sweep()`** (`auth.api.sweep()`) does, in order: prune old events; lease and process due
  events (every run); catalog sync (D10); read the customers of rows that are due; report access
  ended by time (rows marked first, so a report is delivered at most once; rows that ended more
  than `windowDays` days ago are marked and not reported).
- **`readSchedule`** (owner, 17 Nov 2026) is the one plugin option for the schedule, each field
  optional: `leadMinutes` 60, `minGapMinutes` 60, `maxGapMinutes` 1440, `windowDays` 30,
  `missingGapMinutes` 60. The plugin converts it to milliseconds once at start, and refuses a
  negative or non-finite value and a minimum gap above the maximum.
- **The due rule** of a row that is not ended (owner, 16 and 17 Nov 2026), over its marks (its
  end minus the lead; its end; the end of its `missing_since` gap): the lead mark makes it due
  once, until a check after it, whatever the length of the lead. From the later of the other two
  that has passed, it is due right away, then with a gap that doubles from `minGapMinutes` up to
  `maxGapMinutes`. So a row is read once inside the lead, then after its end while it stays
  unrenewed until `windowDays` days after the end, and after its missing gap with no
  `windowDays` limit. A renewal moves `access_ends_at` and starts the schedule again. With the
  defaults, a row that stays unrenewed and not ended is read about 6 times in the first day after
  its end (at the end, then about 1, 2, 4, 8 and 16 hours later) and once a day after that until
  30 days: at most about 36 reads. A missing row whose reads keep failing or answer unknown is
  read once a day for as long as it stays missing and keeps its access until its
  `access_ends_at` (each unknown answer is logged); the first `ok` read that still does not list
  it ends it. A renewed or ended row stops being due, so the cost follows the rows near their
  end, not revenue.
- **`checked_at`** is the schedule's clock, and only `sweep()` sets it: every attempt to read a
  customer, whatever it answers, sets it on the customer's due rows, and so does an event of the
  same run that already read the customer (that customer is not read again). A sync read sets
  nothing, so the writer writes nothing when nothing changed (owner, 17 Nov 2026).
- **Rows a provider stops listing** (owner decision 5, made time-based on 16 Nov 2026): a read
  that knows the customer and does not list a live row sets its `missing_since` if it is null;
  a read at least the gap later (`missingGapMinutes`, default 1 hour) that still does not list
  it ends the row (`expired`). Any read that lists the row clears `missing_since`. A failed read
  and an unknown customer change nothing. Reads closer together than the gap never end a row. This replaces Elite Traders'
  rule "a row not listed is left alone".
- **The hook** `onAccessChange(userId, accessNow)` gets the user's full current list (owner, 17
  Nov 2026: no `before` list); when other writes move it while the hook runs, the hook is called
  again, so projects act on `accessNow` and never count calls.
- **Sandbox:** one option `acceptSandbox` (default false). Sandbox rows are always stored; they
  give access only when it is true. Elite Traders: false in production, true locally and on
  staging. Evening Pages: true.

### D8. `can`, the 403 and the 422

The backend works out `can` for every row from the provider's capabilities, the caller's
permission (`canManage(user)`, a plugin option) and the row's state. `reason` and `managedAt`
come from the provider's optional `describeManagement(product)`, else null:

```json
{ "provider": "revenuecat", "externalProductId": "prod3624ad9bf9", "price": null,
  "can": { "edit": false, "setPrice": false, "archive": false },
  "reason": "Prices and products are managed in App Store Connect and Google Play",
  "managedAt": "https://app.revenuecat.com/…/products/prod3624ad9bf9" }

{ "provider": "nmi", "externalProductId": "pro_yearly_web", "price": { "cents": 4599, "currency": "USD" },
  "can": { "edit": true, "setPrice": true, "archive": true }, "reason": null, "managedAt": null }
```

- **Admin:** `<Button disabled={!row.can.setPrice}>`, with `reason` and a link to `managedAt`.
- **Backend:** the same check refuses the call. A provider that cannot do it: 422
  `provider_action_not_supported`. A caller `canManage` refuses: 403. So a direct call or an old
  admin build cannot get around it.
- **Member app:** `can: { cancel, changePlan, manageInStore, fixPayment }`. A store subscription
  shows "Manage in App Store"; a web subscription shows "Cancel".
- **Billing issue** (owner, 17 Nov 2026). Industry practice: while a store renewal payment is
  failing (billing retry, grace, account hold), the app shows "update your payment in the App
  Store / Google Play" with the store's link, and offers no new purchase. The core stores the
  provider's `billingIssue` on the row (`billing_issue`), and a purchase row carries
  `billingIssue`, `can.fixPayment` (a live `app_store` or `play_store` row with a billing issue),
  `reason` (the sentence to show, when `fixPayment`) and `managedAt` (the store's subscriptions
  page, for every store row). "No new purchase while a billing issue is open" is the project's
  rule, not the core's: Elite Traders keeps it (elite-traders/et-backend#274).
- **Admin reads** (owner, 17 Nov 2026): the purchase list (filters and pages), one user's rows
  with their history, and the history log across users, for a caller that `canRead(user)` or
  `canManage(user)` accepts. `canRead` is for staff who look and change nothing (a moderator). An
  admin purchase row carries `can: { removeGrant }`, true only for a live grant and a caller
  `canManage` accepts. Search by name or email is the project's: the core does not own the user
  table, so the project passes a `userId`.
- **One price per row** (owner question, 17 Nov 2026): each sellable price is its own
  `provider_product` row, so one product can have one web price per currency.
- **Action routes in this change:** only `setPrice`. Product create, update and archive,
  `checkout`, `cancel` and `changeProduct` come with the NMI change, their first caller; `can`
  already reports them.

### D9. The RevenueCat adapter (mirror)

- A client generated from RevenueCat's official version 2 OpenAPI file, kept in the package with
  the date it was taken.
- `readState`: `GET /projects/{project_id}/customers/{customer_id}/subscriptions` and
  `.../purchases`, every page. `catalog.listProducts`: `GET /projects/{project_id}/products`.
- The webhook names customers: `transferred_to`, `transferred_from`, `app_user_id`,
  `original_app_user_id`, `aliases`, each once. Two of its fields are read beyond that, for the
  read it causes: the grace expiry (D5) and the end reason of the subscription it names
  (`expiration_reason`, `cancel_reason`; spec `revenuecat-adapter`). RevenueCat's restore behaviour must be "Transfer
  to new App User ID".
- The customer id is the user's id: projects set RevenueCat's app user id to it.
- The client's types come from `openapi-typescript`, and its calls go through `openapi-fetch`.
- `catalog.listProducts` answers each product's `id` (`prod…`) and `store_identifier`;
  `provider_product.external_product_id` holds the `prod…` id (D10).

Facts carried from Elite Traders' spike of 16 Nov 2026 (`src/lib/revenuecat/documented-facts.ts`
and `add-store-subscriptions` design "Spike"), unchanged:

| Fact                                                                                                       | State                                                                                         |
| ---------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| RevenueCat's own subscription `id` stays the same across renewals; `store_subscription_identifier` changes | Proven (Test Store). Assumed for the App Store, Google Play, a Play plan switch and a restore |
| The subscription object has no grace end date                                                              | Proven (Test Store)                                                                           |
| The subscription object has no refund flag                                                                 | Proven (Test Store). That a refunded subscription is still listed is assumed                  |
| `period_end` is the later of `current_period_ends_at` and `ends_at`                                        | Proven (Test Store). Assumed for the real stores                                              |
| A page is `{ object, items, next_page, url }`; `next_page` is null on the last page; `limit` at most 100   | Proven                                                                                        |
| `environment` takes only `sandbox` or `production`                                                         | Proven                                                                                        |
| An unknown customer is `404` with type `resource_missing`                                                  | Proven                                                                                        |
| `product_id` is RevenueCat's product id (`prod…`), not the store's                                         | Proven (Test Store). Google Play not tested                                                   |
| Test Store purchases send webhooks (`TEST_STORE`, `SANDBOX`) and are listed as `test_store`, `sandbox`     | Proven                                                                                        |
| An ended Test Store subscription is still listed with `gives_access` false                                 | Proven                                                                                        |
| `GET /products` answers `200` with the staging key                                                         | Proven (owner decision 3)                                                                     |
| `will_renew` is false only for `will_not_renew` and `will_pause` (Elite Traders' client rule)              | Assumed for `has_already_renewed` and the real stores                                         |
| A trial shows as `status` `trialing`                                                                       | Assumed (not in the spike)                                                                    |
| `.../purchases` items carry `store`, `environment` and `status` `owned` or `refunded` (Evening Pages)      | Assumed here; `environment` is part of the row key                                            |
| An event's `transaction_id` or `original_transaction_id` equals the subscription's `store_subscription_identifier` | Assumed (the Test Store spike has both equal to it); checked on the first real `EXPIRATION` or `CANCELLATION` event |
| A refund is a `CANCELLATION` with `cancel_reason` `CUSTOMER_SUPPORT`                                       | RevenueCat's webhook docs; not seen on a real event                                          |
| A subscription that ends with `auto_renewal_status` `will_change_product` ended for another product         | Assumed (the OpenAPI file: "set to change product at the end of the period")                 |

### D10. Catalog matching

`provider_product.external_product_id` holds the provider's own product id (RevenueCat's
`prod…`). Each declared product lists its store identifiers (for example `pro_yearly`, and
`pro_yearly:annual` for Google Play). Catalog sync matches them against RevenueCat's
`store_identifier`; a listed product with no match is skipped with a warning, once per product
while the process runs, because RevenueCat also lists archived products. Two declared products
with one store identifier are refused at start. Only new or changed mappings are written, through
the same save-and-report step as the start-up product write, so `onAccessChange` is called for
the users whose access a new mapping changes; prices are never touched. A catalog that cannot be
read (RevenueCat rejects rather than answer part of it; the NMI stub throws) is logged and
counted in `sweep()`'s failures, and its mappings are left alone. Catalog sync runs in `sweep()`
for every provider, and once per read for the read's provider when the read lists a provider
product id with no mapping, before its purchases are written, so the row gives access at once.
A read starts that sync at most once per provider account in 10 minutes (a constant), and reads
meanwhile share the last run, also while it runs: a user who owns an archived or undeclared
product would otherwise make every sync call and webhook list RevenueCat's products again.

### D11. The NMI adapter (drive), interface only

`nmi(options)` implements all six groups, channel `web`. Every method is a stub that throws "not
built yet". The NMI change fills them in without changing the core (page, plan step 4).

### D12. Testing, tooling and branches

Every database test runs twice from one file: on Postgres 18 and on SQLite. Tooling:
TypeScript, Vitest, Postgres through testcontainers (or docker compose), SQLite through
`better-sqlite3`. The two store files of each pair differ only in imports, the `db` type and the
five transactions, which SQLite runs synchronously inside `tx`. A D1 store and its run
(Miniflare) are a later change (Risks). Adapters are tested against
saved real answers (the Elite Traders spike fixtures are the first ones). The core is tested
with fake providers: one mirror, one drive.

Task groups merge into the integration branch `feat/core`; it merges into `main` when all
groups are done.

### D13. The core owns its tables (Drizzle, Postgres and SQLite)

Owner decision, 16 Nov 2026 (option A of the former open question 1). The core declares the
seven tables as Drizzle schemas, one for Postgres and one for SQLite, and runs its own queries:
the conditional upsert (D5) and the `UPDATE … RETURNING` lease (D6). The Better Auth plugin is
used only for the routes, the session and the link to Better Auth's `user` id. The project
passes its Drizzle handle to the plugin and applies the core's migrations (generated by
`drizzle-kit` per dialect) beside its own. One test checks that the two schema files declare the
same tables, columns and indexes.

Rejected: Better Auth's adapter plus raw SQL (option B). The two hardest queries would bypass
the adapter in hand-written SQL per dialect, and the core would depend on Better Auth's internal
table naming.

## Owner decisions (16 Nov 2026)

1. **Where it lives:** `devmonks-co/subscriptions-core` (private), a monorepo used locally as a
   path dependency. No npm publish for now.
2. **Scope v1:** subscriptions plus one-time purchases (lifetime, items).
3. **Key permission:** Products read was added to the staging key. Checked: `GET /products`
   answers `200`.
4. **Web prices:** stored in `provider_product` and edited in admin. No separate price table.
5. **Rows a provider stops listing:** end a row when its customer is read and the row has not
   been listed for a gap (first two reads in a row; changed on 16 Nov 2026 to a time gap, D7).
6. **Store grace period:** read grace from the webhook's expiry field when present; otherwise no
   access during grace.

## Risks / Trade-offs

- **SQLite is not D1, and D1 is not supported yet.** The SQLite store runs on `better-sqlite3`
  with interactive transactions. D1 has none (only `batch()`) and runs over the network, so a D1
  store is its own change, designed around `batch()` (the history lines then need an insert that
  checks the upsert changed the row), with a Miniflare run. Mooncap's adoption needs it.
- **A slow read can write an older state after a newer one.** The writer has no order check; the
  next read corrects it.
- **The page's grace rule reads a webhook field** while the core's rule is "never apply an
  event". The two meet in two places, both in the adapter: a grace expiry that extends
  `access_ends_at` while the provider still reports a billing issue, and the end reason of a
  subscription the event names (D9). Neither decides whether there is access. The field names (assumed `expiration_at_ms`, or
  `grace_period_expiration_at_ms` on a billing issue) are to verify on the first real grace
  event.
- **RevenueCat facts still assumed** (table in D9) can break the mapping on the real stores. The
  first real store test pass in Elite Traders checks them.
- **`sweep()` never reads lifetime rows or rows far from their end, and reads a row about once
  around its end.** A lost refund webhook for them is caught only at the user's next sync.
- **Vendored packs go stale by hand** (D1). A fix here reaches a project only when someone runs
  `bun run pack`, copies the files and commits them there; nothing warns when a project's packs
  are older than this repository. Acceptable for one project; a private registry replaces it
  once a second one adopts.
- **The optional peer on the core** (D1) means Bun does not refuse an adapter installed without
  the core, and with `skipLibCheck: true` the adapter's types then fall back to `any` rather than
  fail. In practice the project always lists the core: it needs the plugin.
- **A replaced pack needs `bun update`** (D1). The lockfile pins each `file:` tarball by sha512;
  without the update a clean-cache frozen install fails (`IntegrityCheckFailed`) and a warm-cache
  one silently keeps the old code (checked on 17 Nov 2026).

## Dependencies between task groups

| Group                    | Needs   | Runs at the same time as |
| ------------------------ | ------- | ------------------------ |
| 1. Workspace and harness | nothing |                          |
| 2. Schema and writer     | 1       |                          |
| 3. Queue                 | 2       | 4                        |
| 4. Access and `can`      | 2       | 3                        |
| 5. Sync and `sweep()`    | 3, 4    | 7, 11                    |
| 6. Catalog               | 4, 5    | 7, 8, 9, 11              |
| 7. RevenueCat reader     | 3       | 5, 6, 11                 |
| 8. RevenueCat one-time   | 7       | 6, 9, 10                 |
| 9. RevenueCat webhook    | 7       | 6, 8, 10                 |
| 10. RevenueCat catalog   | 6, 7    | 8, 9                     |
| 11. NMI stubs            | 4       | 5 to 10                  |
| 12. Docs                 | all     |                          |
| 13. Elite Traders parity | 12      |                          |

Groups that run at the same time touch different files, except the core's plugin entry, where
each adds its own lines. Each session merges the latest base before it opens its pull request.

## Open questions

None. Open question 1 was settled by the owner on 16 Nov 2026 (D13).
