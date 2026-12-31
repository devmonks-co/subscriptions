# web-billing Specification

## Purpose
How a signed-in user buys, changes, cancels and manages a web subscription, whichever provider sells it.
## Requirements
### Requirement: A signed-in user starts a checkout

`POST /subscriptions/checkout` SHALL take `{ provider, externalProductId }` from a signed-in user,
call that provider's `billing.checkout`, and answer `{ url }`, where the user pays. It SHALL write
no `purchase` row: the row comes from a read after the payment. An unknown provider, or a product
id that is not mapped to an active declared product of kind `subscription`, SHALL get `404`. A
provider without `billing` SHALL get `422` `provider_action_not_supported`.

#### Scenario: Checkout answers a URL

- **WHEN** a signed-in user starts a checkout for a mapped price of a drive provider
- **THEN** the provider gets the user's id, email and verified state, and the answer is its URL

#### Scenario: Checkout of an unmapped price refused

- **WHEN** a user starts a checkout for a product id with no `provider_product` row
- **THEN** the answer is `404` and the provider is not called

#### Scenario: Checkout at a mirror provider refused

- **WHEN** a user starts a checkout for a mapped product of a provider without `billing`
- **THEN** the answer is `422` with type `provider_action_not_supported`

### Requirement: No checkout while the user already pays for the same access

Before it calls the provider, checkout SHALL read the user's customers at every registered
provider, as the sync route does, and write what they list. It SHALL then refuse with `409`, type
`already_subscribed`, naming the purchase and its channel, when the user has a purchase that is
not a grant, shares an entitlement with the wanted product, and either gives access now (the
access rule) or is not ended and will renew or has a billing issue. A sandbox purchase SHALL
count only when `acceptSandbox` is true. When a provider cannot be read, checkout SHALL answer
`503`.

#### Scenario: Checkout refused while the user pays in the App Store

- **WHEN** a user's `app_store` subscription for `pro` is not stored yet, and the user starts a
  web checkout for a product that gives `pro`
- **THEN** the subscription is stored, the answer is `409` naming the App Store, and no checkout
  is made

#### Scenario: Checkout refused while a payment is failing

- **WHEN** a user has a web row for `pro` that is not ended, has a billing issue, and whose access
  has passed, and starts a checkout for `pro`
- **THEN** the answer is `409` with type `already_subscribed`

#### Scenario: Checkout allowed beside a grant

- **WHEN** a user whose only access to `pro` is a grant starts a checkout for `pro`
- **THEN** the answer is the checkout URL

#### Scenario: Checkout allowed beside a sandbox purchase

- **WHEN** `acceptSandbox` is false, and a user with a renewing sandbox purchase of `pro` whose
  payment is failing starts a checkout for `pro`
- **THEN** the answer is the checkout URL

#### Scenario: Checkout stopped when a provider cannot be read

- **WHEN** a user starts a web checkout while another registered provider answers `unavailable`
- **THEN** the answer is `503` and no checkout is made

### Requirement: The user cancels and changes their own web subscription

The cancel and change routes SHALL act only on the caller's own row (else `404`), run the check behind
`can`, and call the provider: `POST /subscriptions/cancel` (`{ purchaseId }`) and
`POST /subscriptions/change-product` (`{ purchaseId, externalProductId }`). After an `ok` the core SHALL read the customer again,
write through the writer with the user as `actor_id`, and answer `{ purchase }`. When that read
fails, the answer SHALL still be `200`, with the row as stored: the change is made, and the next
event or sweep stores it. A new product that is not a mapped, active subscription product of the
same provider account SHALL get `404`.

#### Scenario: Cancel stops the renewal

- **WHEN** a user cancels their renewing web row
- **THEN** the row has `will_renew` false and its access until the period end, and its
  `cancelled` line has the user as `actor_id`

#### Scenario: Plan changed

- **WHEN** a user moves their web row from the monthly to the yearly price
- **THEN** the same row has the yearly product id, and one `plan_changed` line is written

#### Scenario: Another user's row refused

- **WHEN** a user cancels a purchase id that belongs to another user
- **THEN** the answer is `404` and the provider is not called

#### Scenario: Read after a cancel fails

- **WHEN** the provider accepts a cancel and its next read is `unavailable`
- **THEN** the answer is `200` with the stored row, and the provider got one cancel

### Requirement: The user sees what a plan change costs first

`POST /subscriptions/preview-change` (`{ purchaseId, externalProductId }`) SHALL run the checks of
`change-product`, ask the provider's `billing.previewChange`, and answer `{ preview }`: the currency,
what is charged now and the tax in it, the earlier credit used, the new credit, the next renewal and
its price. It SHALL change nothing at the provider and write nothing. A provider without
`previewChange` SHALL get `422`. The core SHALL NOT work out an amount itself.

#### Scenario: Cost of a plan change

- **WHEN** a user asks what moving their web row to the yearly price costs
- **THEN** the answer is the provider's numbers, and the row and the subscription are unchanged

#### Scenario: Cost refused where the change is

- **WHEN** a user asks about another user's row, a price that is not mapped, or a row with a billing issue
- **THEN** the answer is `404`, `404` and `409`, and the provider is not asked

#### Scenario: Provider that cannot say the cost

- **WHEN** the row's provider has `billing` without `previewChange`
- **THEN** the answer is `422` with type `provider_action_not_supported`

### Requirement: A provider's refusal reaches the screen

When a billing call answers `refused`, the route SHALL answer `409` with the reason as its `type`
and write nothing. When it answers `unavailable`, the route SHALL answer `503`. The core SHALL NOT
repeat a billing call by itself.

#### Scenario: Failed payment on a plan change

- **WHEN** the provider refuses a plan change with `payment_failed`
- **THEN** the answer is `409` with type `payment_failed`, and the row is unchanged

#### Scenario: Provider down during a plan change

- **WHEN** the provider answers `unavailable` to a plan change
- **THEN** the answer is `503`, and the provider was called once

### Requirement: The user gets a fresh link to manage a web subscription

`POST /subscriptions/manage` (`{ purchaseId }`) SHALL ask the row's provider for a new
`managementLink`, with `fixPayment` true when the row has a billing issue, and answer `{ url }`.
The link SHALL NOT be stored or logged. The same ownership and `can` checks apply.

#### Scenario: Link to fix a payment

- **WHEN** a user with a billing issue on their web row asks for the manage link
- **THEN** the provider is asked with `fixPayment` true, and the answer is its URL
