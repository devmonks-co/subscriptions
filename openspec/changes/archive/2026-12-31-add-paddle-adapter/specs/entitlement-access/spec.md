## MODIFIED Requirements

### Requirement: Every row carries what may be done with it

Every product row and every purchase row the core's API returns SHALL carry a `can` object,
worked out by the backend from three inputs: the provider's capabilities, the caller's
permission, and the row's state. A product row SHALL also carry `reason` (why an action is not
possible) and `managedAt` (a link to where the product is managed), both from the provider's
optional `describeManagement(product)`, else null. A grant product's own mapping row (provider
`admin`) SHALL carry a `reason` that says it is an admin grant. The caller's permission is the
plugin option `canManage(user)`.

- Product row (`provider_product`), for an admin:
  `can: { edit, setPrice, archive }`. `edit` needs `catalogAdmin`, `setPrice` needs `pricing`,
  `archive` needs `catalogAdmin` and an active product.
- Purchase row, for its own user:
  `can: { cancel, changePlan, manageInStore, manageOnWeb, fixPayment }`. `cancel` needs
  `billing`, `will_renew` true and no `ended_at`; `changePlan` needs what `cancel` needs and
  `billing_issue` false; `manageInStore` needs channel `app_store` or `play_store` and no
  `ended_at`; `manageOnWeb` needs a provider with `managementLink` and no `ended_at`;
  `fixPayment` needs `manageInStore` or `manageOnWeb`, and `billing_issue` true. The row SHALL
  also carry `billingIssue`, `managedAt` (the store's subscriptions page for an `app_store` row,
  `https://apps.apple.com/account/subscriptions`, or a `play_store` row,
  `https://play.google.com/store/account/subscriptions`, else null) and `reason` (when
  `fixPayment` is true, a sentence that the renewal payment failed and that the user updates
  their payment, in that store for a store row; else null). A web row's `managedAt` SHALL be
  null: its link is temporary, and the screen asks the manage route for one (spec
  `web-billing`). Not offering a new store purchase while a store payment fails is the project's
  rule (Elite Traders: elite-traders/et-backend#274), not the core's.

The UI SHALL read `can` and never check a provider name.

#### Scenario: Product row of a mirror provider

- **WHEN** an admin lists products, and one `provider_product` row belongs to a provider with
  `webhook`, `readState` and `catalog` only
- **THEN** that row's `can` is `{ edit: false, setPrice: false, archive: false }`, with a
  `reason`

#### Scenario: Product row of a drive provider

- **WHEN** an admin lists products, and one active `provider_product` row belongs to a provider
  with all six groups
- **THEN** that row's `can` is `{ edit: true, setPrice: true, archive: true }`, and `reason` is
  null

#### Scenario: Store subscription row for its user

- **WHEN** a user reads their live `app_store` subscription from a mirror provider
- **THEN** its `can` is
  `{ cancel: false, changePlan: false, manageInStore: true, manageOnWeb: false, fixPayment: false }`

#### Scenario: Web subscription row for its user

- **WHEN** a user reads their live `web` subscription that will renew, from a drive
  provider with `managementLink`
- **THEN** its `can` is
  `{ cancel: true, changePlan: true, manageInStore: false, manageOnWeb: true, fixPayment: false }`

#### Scenario: Billing issue shown on the purchase row

- **WHEN** a read lists a user's live `app_store` subscription with a billing issue, and the user
  reads their purchase rows
- **THEN** the row has `billingIssue` true, `can.fixPayment` true, a `reason` that says to update
  the payment in the App Store, and `managedAt` the App Store's subscriptions page

#### Scenario: Billing issue cleared by a later read

- **WHEN** a read lists a user's live `play_store` subscription with a billing issue, a later read
  lists it without one, and the user reads their purchase rows
- **THEN** the row has `billingIssue` false, `can.fixPayment` false, `reason` null, and
  `managedAt` Google Play's subscriptions page

#### Scenario: Product row of a grant

- **WHEN** an admin lists products, and `admin_pro` is a declared grant product
- **THEN** its `provider_product` row (provider `admin`) has `can`
  `{ edit: false, setPrice: false, archive: false }`, and a `reason` that says it is an admin
  grant

#### Scenario: Cancelled web subscription row for its user

- **WHEN** a user reads their live `web` subscription that will not renew, from a drive provider
  with `managementLink`
- **THEN** its `can.cancel` and `can.changePlan` are false, and `can.manageOnWeb` is true

#### Scenario: Billing issue on a web row

- **WHEN** a user reads their live `web` subscription with a billing issue, from a drive provider
  with `managementLink`
- **THEN** the row has `can.fixPayment` true, `can.changePlan` false, a `reason` that says to
  update the payment, and `managedAt` null

### Requirement: The backend refuses what the provider cannot do

The core SHALL refuse an action the provider cannot do. Every action the core exposes SHALL run
the same check as `can`. The core exposes `setPrice`, `checkout`, `cancel`, `changeProduct` and
the manage link; product create, update and archive come with the first provider that implements
them, with the same check. When the provider does not implement the group the action needs, the
core SHALL answer `422` with the type `provider_action_not_supported` and call nothing at the
provider. When the provider can do it but the row's state does not allow it (`can` is false), it
SHALL answer `409` with the type `not_possible_now`. When `canManage` refuses the caller of an
admin action, it SHALL answer `403`. So a direct call or an old admin build cannot get around it.

#### Scenario: Unsupported action refused with 422

- **WHEN** an admin calls `setPrice` on a `provider_product` row of a provider without
  `pricing`
- **THEN** the answer is `422` with type `provider_action_not_supported`, and the row is
  unchanged

#### Scenario: Cancel refused for a store row

- **WHEN** a user calls cancel on their live `app_store` row, from a mirror provider
- **THEN** the answer is `422` with type `provider_action_not_supported`, and the row is unchanged

#### Scenario: Second cancel refused

- **WHEN** a user calls cancel on their web row that will not renew
- **THEN** the answer is `409` with type `not_possible_now`, and the provider is not called
