# purchase-records Specification

## Purpose

Declared products, the one writer of purchase rows and their history, customer links, and a deleted user's data.
## Requirements
### Requirement: Products are declared in the project's code

The project SHALL pass its products to `subscriptions({ products })`: for each, a `key`, a
`kind` (`subscription`, `one_time` or `grant`), an `interval` (`month`, `year` or none), an
optional `trialDays`, and the entitlements it gives. Each product MAY list its store identifiers
(`storeIdentifiers`) for catalog sync (spec `product-catalog`). The core SHALL write them to `product` and `product_entitlement` at plugin
start, as an upsert that changes only what differs, in one transaction. A product that is no
longer declared SHALL be set `active` false, not deleted, so old purchases keep their product.
An entitlement that a declared product no longer lists SHALL be deleted from
`product_entitlement`. For each declared product of kind `grant`, the core SHALL also write a
`provider_product` row with provider `admin`, account `default` and `external_product_id` the
product's key, so grant rows reach their product the same way as every other row. When a
declared product's kind is no longer `grant`, the core SHALL delete that `provider_product` row.

#### Scenario: Declared products written

- **WHEN** the plugin starts with `pro_yearly` (subscription, year, entitlement `pro`) and
  `admin_pro` (grant, entitlement `pro`)
- **THEN** `product` holds both keys as active, `product_entitlement` holds
  (`pro_yearly`, `pro`) and (`admin_pro`, `pro`), and `provider_product` maps (`admin`,
  `default`, `admin_pro`) to `admin_pro`

#### Scenario: Product no longer declared

- **WHEN** `pro_yearly` is stored and has a purchase, and the plugin starts without it
- **THEN** `pro_yearly` stays in `product` with `active` false, and its `provider_product` row
  still maps its purchases' external product id to it

#### Scenario: Product no longer a grant

- **WHEN** `admin_pro` is stored as a `grant` with its `provider_product` row, and the plugin
  starts with `admin_pro` of kind `one_time`
- **THEN** `provider_product` no longer maps (`admin`, `default`, `admin_pro`)

#### Scenario: Entitlement removed from a declared product

- **WHEN** `pro_yearly` is stored with entitlements `pro` and `signals`, and the plugin starts
  with `pro_yearly` giving only `pro`
- **THEN** `product_entitlement` holds (`pro_yearly`, `pro`) and no longer holds
  (`pro_yearly`, `signals`)

### Requirement: One writer saves only what changed

Every change to `purchase` SHALL go through the writer. The writer takes neutral purchases from
one provider account and one customer, and the cause (a provider event, a sync, a sweep or an
admin). For each neutral purchase it SHALL find the row by (`provider`, `account`,
`environment`, `external_id`):

- no row: create it and write one `purchase_event` line of type `started`;
- a row with the same values: write nothing, and no history line;
- a row with other values: update that same row and write one line per change.

History types SHALL be: `started`, `renewed` (`period_end` moved later), `plan_changed`
(`external_product_id` changed), `cancelled` (`will_renew` true to false), `uncancelled`
(`will_renew` false to true), `grace_started` (a billing issue began with access), `expired`
(`ended_at` newly set, no refund), `refunded` (`ended_at` newly set with `end_reason`
`refund`), `revoked` (a grant removed), `granted`, `transferred` (the row moved to another
user) and `restored` (an ended row gives access again). One write MAY add several lines, in
the order the changes happened; each line's `seq` SHALL record its place in that order (0, 1,
…), so the order can be read back. A change that is none of these SHALL update the row with no
line.

An ended row's `end_reason` SHALL be one of: `expired` (it ran out, or the provider stopped
listing it, with no more specific reason), `refund`, `cancelled` (the user turned off renewal and
it ran out), `billing_error` (a renewal payment failed), `plan_changed` (it ended because the
user moved to another product) and `admin` (an admin removed a grant). The provider maps what it
reports to them. Each line's `state` SHALL be a snapshot of the
row after the write, and it SHALL carry the cause's `provider_event_id`, `actor_id` and
`reason` when the cause has them. The row write and its lines SHALL land together, in one
transaction.

The writer SHALL keep `access_ends_at` no later than `ended_at` on a row whose `ended_at` is
set. When the stored row already has `ended_at` and the neutral purchase is also ended, with the
same `period_end`, the writer SHALL keep the earlier of the two `ended_at` (and the
`access_ends_at` it bounds) and that end's `end_reason`, the stored one when the two ends are
equal: so an ended row read again writes nothing, also when the provider ends it at the read's
time (a RevenueCat subscription without access), a reason that only a webhook carried survives
the reads after it, and an earlier `ended_at` lowers access. The other way round, a webhook's
reason read after another read already ended the row in that period is not taken: the first end
seen keeps its reason. A renewal that ends again
(a new `period_end`) takes its new end. It SHALL use a conditional upsert on the unique key, never
a row lock (`FOR UPDATE`). The upsert SHALL also require that the stored row
still equals the row its changes were worked out from; when it does not, the writer SHALL read
the row again and work out the changes again, so two writes of one row at the same time never
write history from a stale row.

#### Scenario: New purchase creates a row

- **WHEN** the writer gets a subscription it has no row for
- **THEN** one `purchase` row exists with the neutral values and one `started` line

#### Scenario: Same state twice writes nothing

- **WHEN** the writer gets the same neutral purchase a second time
- **THEN** the row is unchanged and no new history line is written

#### Scenario: Extra provider data that JSON drops writes nothing

- **WHEN** the writer gets the same neutral purchase a second time, and its `provider_data` holds
  values JSON does not keep as they are (`undefined`, a date, `NaN`)
- **THEN** the second write changes nothing and does not fail, as `provider_data` is compared as it
  is stored

#### Scenario: Renewal updates the same row

- **WHEN** the writer gets a stored subscription again with a later `period_end` and
  `access_ends_at`
- **THEN** the user still has one row for it, its period has moved, and the new line is
  `renewed`

#### Scenario: Auto-renew turned off

- **WHEN** the writer gets a stored subscription again with `will_renew` false
- **THEN** the row has `will_renew` false, `access_ends_at` is unchanged, and the new line is
  `cancelled`

#### Scenario: Ended row keeps access no later than its end

- **WHEN** the writer gets a purchase with `ended_at` set and a later `access_ends_at`
- **THEN** the stored `access_ends_at` equals `ended_at`, and the line is `expired`

#### Scenario: Ended row read again writes nothing

- **WHEN** the writer gets a stored refunded one-time purchase again, with the same `end_reason`
  and a later `ended_at` and `access_ends_at` (the read time)
- **THEN** the row is unchanged and no new history line is written

#### Scenario: Subscription without access read again writes nothing

- **WHEN** a live subscription is read as ended at the read's time with no `end_reason`, then
  read again the same way a moment later, and `sweep()` runs
- **THEN** the second read changes no row and writes no history line, and `onAccessChange` is
  called once, with no entitlements

#### Scenario: Ended row keeps its end reason

- **WHEN** a stored subscription has `ended_at` set with `end_reason` `refund`, and the writer
  gets it again in the same period with a later `ended_at` and `end_reason` `expired`
- **THEN** the row is unchanged, with `end_reason` `refund`, and no new history line is written

#### Scenario: Plan change writes its line

- **WHEN** the writer gets a stored subscription again under another `external_product_id`
- **THEN** the row has the new `external_product_id`, and the new line is `plan_changed`

#### Scenario: Ended row given access again is restored

- **WHEN** a stored subscription has `ended_at` set, and the writer gets it again with no
  `ended_at` and a later `period_end`
- **THEN** the row's `ended_at` and `end_reason` are null, and the new lines are `restored`
  then `renewed`

#### Scenario: Grace start writes its line

- **WHEN** a stored subscription without a billing issue is written again with a billing issue
  and an `access_ends_at` 3 days after its `period_end`
- **THEN** the row has `billing_issue` true and that `access_ends_at`, and the new line is
  `grace_started`

#### Scenario: Earlier end from the provider is taken

- **WHEN** a stored subscription has `ended_at` set, and the writer gets it again with the same
  `end_reason` and period and an earlier `ended_at` and `access_ends_at`
- **THEN** the stored `ended_at` and `access_ends_at` equal the earlier end

#### Scenario: Several changes in one write keep their order

- **WHEN** the writer gets a stored subscription again with a later `period_end` and
  `will_renew` false
- **THEN** the write adds `renewed` with `seq` 0 and `cancelled` with `seq` 1

#### Scenario: Two writes of one purchase at once

- **WHEN** one write has read a stored subscription, and before it saves, another write saves
  the subscription with `will_renew` false; the first write then gets it with a later
  `period_end` and `will_renew` true
- **THEN** the lines are `started`, `cancelled`, `renewed`, `uncancelled`, and the row has the
  first write's values

### Requirement: The provider's product id is mapped to our product

A `purchase` row SHALL store the provider's `external_product_id` as it is, and no product of its
own. Its product SHALL be the one `provider_product` maps (`provider`, `account`,
`external_product_id`) to, read whenever it is needed, so a row starts giving access as soon as
its mapping exists. When no `provider_product` row matches, the writer SHALL still store the row
and log a warning that names the provider, the account and the external product id.

The row's `kind` SHALL be the provider's fact (`subscription` or `one_time`). When it differs
from the mapped product's `kind`, the writer SHALL store the provider's kind and log a warning
that names the provider, the account, the purchase's external id and both kinds.

#### Scenario: Unmapped product mapped later

- **WHEN** a row was stored with no `provider_product` row for its external product id, and such
  a row is then added
- **THEN** the row gives access to the mapped product's entitlements with no write, and writing
  the same purchase again adds no history line

#### Scenario: Kind differs from the product

- **WHEN** the writer gets a subscription whose external product id is mapped to a `one_time`
  product
- **THEN** the row is stored with kind `subscription`, and one warning names the provider, the
  account, the purchase and both kinds

### Requirement: A customer belongs to one user, and a restore moves it

`billing_customer` SHALL link a provider's customer, by (`provider`, `account`, `environment`,
`external_customer_id`), to one user. When the writer writes a customer's purchases for a user,
it SHALL create the link or move it to that user. A stored purchase that a provider now lists
under another user's customer SHALL move to that user: its `user_id` changes and the line is
`transferred`.

#### Scenario: Transfer to another customer

- **WHEN** user A holds a stored subscription, and the writer gets the same subscription (same
  key) from user B's customer
- **THEN** the row's `user_id` is B, the line is `transferred`, and A has no row for it

### Requirement: A deleted user's purchase data goes with the user

When Better Auth deletes a user, the core SHALL delete, in one transaction, the user's
`purchase` rows, the `purchase_event` lines that name the user or belong to one of those rows,
the user's `billing_customer` links and the user's `sync_limit` row. It uses Better Auth's user-deletion hook, beside any
hook the project sets. Other users' rows and lines SHALL stay, also those of a row the user once
held. `provider_event` rows are left to the 90-day prune.

#### Scenario: Deleted user's purchase data removed

- **WHEN** user A has a subscription with its customer link and lines, and a grant; user B holds
  a row that moved from A, with A's `started` line and B's `transferred` line; and A is deleted
  through Better Auth
- **THEN** A has no `purchase` row, no `billing_customer` link and no `purchase_event` line; B's
  row and its `transferred` line remain, and A's `started` line on it is gone

#### Scenario: Sync count deleted with the user

- **WHEN** a user who has called the sync route is deleted through `deleteUserData`
- **THEN** no `sync_limit` row names the user

### Requirement: A stored grace end is not lowered while the billing issue lasts

The writer SHALL store the neutral purchase's billing issue on the row (`billing_issue`), as the
provider's fact from the latest read: true while a store renewal payment is failing (billing
retry, grace, account hold), false once a read no longer reports it. A change of `billing_issue`
alone writes no history line.

When a neutral purchase reports a billing issue, the writer SHALL NOT lower a stored
`access_ends_at` that is later than the new one. A neutral purchase without a billing issue, or
with `ended_at` set, SHALL be written as it is.

#### Scenario: Grace end kept by a later read

- **WHEN** a stored subscription has `access_ends_at` 3 days after its period end from a grace
  expiry, and the writer gets it again with a billing issue and `access_ends_at` equal to the
  period end
- **THEN** the stored `access_ends_at` is unchanged

#### Scenario: Grace end dropped when the billing issue is over

- **WHEN** the same stored subscription is written again with no billing issue, `ended_at` not
  set, and `access_ends_at` equal to the period end
- **THEN** the stored `access_ends_at` equals the period end

### Requirement: Checkout links a customer and never moves one

The core SHALL link the customer a checkout answers to the signed-in user, in
`billing_customer`, before it answers the checkout URL. It SHALL write the link only when that
customer has none. When the customer is linked to another user, the link SHALL stay as it is and
the checkout SHALL answer `409` with type `customer_of_another_user` and no URL.

#### Scenario: Customer linked before payment

- **WHEN** a user with no linked customer starts a checkout
- **THEN** the provider's customer is linked to the user when the URL is answered, and the user
  has no `purchase` row

#### Scenario: Customer of another user refused

- **WHEN** user B starts a checkout and the provider answers a customer linked to user A
- **THEN** the answer is `409` with no URL, and the customer is still linked to A

### Requirement: Two renewing purchases of the same access are logged

The core SHALL log one warning that names the user and both rows when a write leaves a user with two
purchases that both renew and share an entitlement, and one of them was not renewing before the write. It SHALL cancel neither. A sandbox purchase SHALL count only when `acceptSandbox` is
true.

#### Scenario: Paid in two places

- **WHEN** a user has a renewing web row that gives `pro`, and a read lists a new renewing
  `app_store` subscription that gives `pro`
- **THEN** both rows are stored, the user has `pro`, and one warning names both rows

#### Scenario: Replaced purchase listed after its successor

- **WHEN** a user has a renewing purchase that gives `pro`, and one read lists a new renewing
  purchase that gives `pro` and then the old one, no longer renewing
- **THEN** no warning is logged

#### Scenario: Sandbox purchase raises no warning

- **WHEN** `acceptSandbox` is false, a user has a renewing web row that gives `pro`, and a read
  lists a new renewing sandbox subscription that gives `pro`
- **THEN** no warning is logged

### Requirement: Access past the period end is grace only with a billing issue

The writer SHALL write `grace_started` when a billing issue begins on a row that keeps access past
its period end, also when the stored row already had access past its period end without a billing
issue.

#### Scenario: Grace after a renewal margin

- **WHEN** a stored row without a billing issue has `access_ends_at` one day after its period
  end, and the writer gets it with a billing issue and `access_ends_at` 14 days after that end
- **THEN** one line `grace_started` is written

### Requirement: The declared products are written only when they changed

A project on Cloudflare Workers builds the plugin for every request. So a build SHALL write the
declared products, entitlements and grant mappings only when the stored ones differ from the
declarations. A write or read of the product list that fails at build SHALL be logged and SHALL
NOT fail the build: sessions and sign-in keep working. The signed-in `/subscriptions/` routes, the
grant calls and `sweep()` SHALL then try the write again before they do anything else, and fail
when it fails.

#### Scenario: Unchanged declarations write nothing

- **WHEN** the declared products are stored and the plugin is built again with the same
  declarations
- **THEN** nothing is written

#### Scenario: Missing product table leaves sign-in working

- **WHEN** the `product` table is missing and the plugin is built
- **THEN** a user can sign up, sign in and read their session, and the sync route and `sweep()`
  fail

#### Scenario: Failed product write tried again

- **WHEN** the write failed at build, the database works again, and a signed-in user calls the
  sync route
- **THEN** the declared products are written and the answer is `200`

### Requirement: A purchase row holds what its subscriber pays

The writer SHALL store on the purchase row what the subscriber is charged for each renewal, which a read
MAY report as an amount in the currency's smallest unit and a currency. Every purchase row
the API returns SHALL carry it as `price` (`{ amount, currency }`, else null), so an old price can
be shown. A read that reports no price SHALL keep the stored one while the row's product is the
same.

#### Scenario: Subscriber's price on the purchase row

- **WHEN** a read lists a subscription charged 900 `USD`, and its user reads their purchase rows
- **THEN** the row has `price` `{ amount: 900, currency: "USD" }`

#### Scenario: Price kept when a read has none

- **WHEN** a stored row has a price, and a later read lists the same product without one
- **THEN** the row keeps its price

#### Scenario: Price dropped when the product changes without one

- **WHEN** a stored row has a price, and a later read lists another product without one
- **THEN** the row's `price` is null
