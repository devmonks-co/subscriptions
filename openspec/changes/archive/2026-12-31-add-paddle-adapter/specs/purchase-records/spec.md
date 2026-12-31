## ADDED Requirements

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

## MODIFIED Requirements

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
