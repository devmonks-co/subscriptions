# entitlement-access Specification

## Purpose

One access rule, admin grants and reads, the access-change hook, and the `can` object with the 403 and 422 behind it.
## Requirements
### Requirement: One access rule

A user SHALL have access to entitlement X when they have a `purchase` row whose product (the
one `provider_product` maps its `provider`, `account` and `external_product_id` to) gives X (by
`product_entitlement`) and whose `access_ends_at` is null or later than now.
`access_ends_at` SHALL be the only time input of the rule: not the status, the period, the
provider or the kind. A row with no `provider_product` mapping SHALL give no access. Where the plugin
option `acceptSandbox` is false (the default), a row with environment `sandbox` SHALL give no
access. The same rule SHALL serve the
access check and the list of a user's entitlements, and it SHALL use the index on
(`user_id`, `access_ends_at`).

#### Scenario: Purchase gives access

- **WHEN** a user has a subscription row for a product that gives `pro`, with `access_ends_at`
  tomorrow
- **THEN** the access check for `pro` answers yes, and the user's entitlements are `pro`

#### Scenario: Expiry ends access

- **WHEN** a user has a subscription row for a product that gives `pro`, with `access_ends_at`
  one second ago
- **THEN** the access check for `pro` answers no

#### Scenario: Refund ends access

- **WHEN** the writer gets a stored subscription again with `ended_at` now and `end_reason`
  `refund`
- **THEN** the access check for its entitlement answers no

#### Scenario: One-time lifetime purchase

- **WHEN** a user has a `one_time` row for a product that gives `pro`, with `access_ends_at`
  null
- **THEN** the access check for `pro` answers yes

#### Scenario: Unmapped product gives no access and logs

- **WHEN** the writer gets a purchase whose external product id has no `provider_product` row
- **THEN** the row is stored with its raw external product id, the access check answers no, and one warning names the provider, account and external product id

#### Scenario: Entitlement from one of several products

- **WHEN** a user has an expired row for a product that gives `pro`, and a live row for another
  product that gives `pro`
- **THEN** the access check for `pro` answers yes

### Requirement: Admin grants are normal purchase rows

An admin SHALL be able to give a user a product of kind `grant`, with an optional end time and
a reason. The reason SHALL be required (1 to 500 characters) on every grant and every removal,
and stored on its history line. The core SHALL store it as a `purchase` row of kind `grant` with provider `admin`,
channel `admin`, account `default`, environment `production`, `external_product_id` the
product's key (mapped at plugin start) and `external_id` equal to the row's own `id`, never a
made-up id derived from the user, and write a `granted` history line with the admin as
`actor_id`. Removing a grant SHALL set `ended_at` to now, `access_ends_at` to now unless it is
already earlier, and `end_reason` `admin`, and write a `revoked` line with the admin as
`actor_id` and the reason. A grant whose access had
already passed keeps its `access_ends_at`, so `sweep()` reports its loss. Only a user that the plugin option
`canManage(user)` accepts SHALL give or remove a grant (else `403`); a product that is not of
kind `grant` SHALL be refused. A grant for a user that does not exist (checked through Better
Auth's adapter) SHALL be refused with `404`. Removing a grant that is already ended SHALL write
nothing and answer `400`, so two removals write one `revoked` line. Removing a grant whose
`access_ends_at` another write moved since the removal read it (the grant given again) SHALL
write nothing and answer `409` with "The grant changed, read it again".

A user SHALL have at most one grant of a product that is not ended (a unique index on
`purchase`, for rows of provider `admin` with no `ended_at`). Giving the product again while
such a grant exists SHALL set that row's `access_ends_at` to the new end (null for no end) and
write another `granted` line with the admin and the reason, so a double click never makes two
rows. A grant SHALL be refused with `409` when the user already gets one of the product's
entitlements from a purchase that is not a grant and gives access now (the access rule, with
`acceptSandbox`), with a message that names that purchase's channel; nothing is written. An end
that is not in the future SHALL be refused with `400`. The core takes an end time; a project
that thinks in days converts them.

The same grant and removal SHALL be callable from the server without a session, as the
server-only `auth.api.grantFromServer` and `auth.api.removeGrantFromServer`, so a project's
command-line scripts can call them. They take the same body plus an `actorId` (required), which
goes on the history line, and follow the same rules and answers, except that `canManage` is not
asked: only server code can call them.

#### Scenario: Admin grant

- **WHEN** an admin gives a user `admin_pro` with no end and the reason "Partner"
- **THEN** the user has a `grant` row with `access_ends_at` null, a `granted` line with the
  admin's id and "Partner", and access to `pro`

#### Scenario: Admin removes a grant

- **WHEN** a user has a `grant` row of `admin_pro` with no end, and an admin removes it with the
  reason "Left the program"
- **THEN** the row's `access_ends_at` is now and its `end_reason` is `admin`, the line is
  `revoked` with the admin's id and "Left the program", and the user has no access to `pro`

#### Scenario: Grant without a reason refused

- **WHEN** an admin gives `admin_pro` with no reason, and again with an empty reason
- **THEN** both answers are `400` and nothing is written

#### Scenario: Removal without a reason refused

- **WHEN** an admin removes a user's live grant with no reason
- **THEN** the answer is `400`, the grant is not ended and no `revoked` line is written

#### Scenario: Grant from the server

- **WHEN** server code calls `grantFromServer` for a user with `admin_pro`, the actor id
  `cli-operator` and the reason "Command line", with no session
- **THEN** the user has a `grant` row and access to `pro`, and the `granted` line has
  `cli-operator` and "Command line"

#### Scenario: Grant removed from the server

- **WHEN** a user has a live grant, and server code calls `removeGrantFromServer` with its id, the
  actor id `cli-operator` and the reason "Command line"
- **THEN** the grant is ended with `end_reason` `admin`, the `revoked` line has `cli-operator`
  and "Command line", and the user has no access to `pro`

#### Scenario: Removal racing an extension changes nothing

- **WHEN** an admin removes a user's live grant of `admin_pro`, and after the removal read the
  row, another admin gives `admin_pro` again with an end in 30 days
- **THEN** the answer is `409` with "The grant changed, read it again", the grant is not ended
  and has the new end, and no `revoked` line is written

#### Scenario: Expired grant removed before the sweep is reported

- **WHEN** a user's grant of `admin_pro` passed its `access_ends_at` an hour ago and was not
  reported, an admin removes it, and `sweep()` runs
- **THEN** the row keeps its `access_ends_at`, and `onAccessChange` is called once, with no
  entitlements

#### Scenario: Grant again extends the live grant

- **WHEN** a user has a `grant` row of `admin_pro` with no end, and an admin gives `admin_pro`
  again with an end in 30 days and the reason "Extended"
- **THEN** the user still has one `grant` row, its `access_ends_at` is the new end, and there
  are two `granted` lines with the admin's id

#### Scenario: Grant with an end that has passed refused

- **WHEN** an admin gives `admin_pro` with an end time of yesterday
- **THEN** the answer is `400` and nothing is written

#### Scenario: Grant refused while the user pays

- **WHEN** a user has a live App Store subscription for a product that gives `pro`, and an admin
  gives `admin_pro`, which gives `pro`
- **THEN** the answer is `409` with a message that names the App Store, and nothing is written

#### Scenario: Grant for an unknown user refused

- **WHEN** an admin gives `admin_pro` to a user id that no user has
- **THEN** the answer is `404` and nothing is written

#### Scenario: Grant refused for a non-admin

- **WHEN** a user that `canManage` refuses tries to give a grant
- **THEN** the answer is `403` and nothing is written

### Requirement: Admins read purchases and their history

The core SHALL offer three read routes for a caller that the plugin option `canRead(user)` or
`canManage(user)` accepts (else `403`). `canRead` reads and changes nothing, so a moderator can
see what a member has. Each answer is newest first.

- `GET /subscriptions/admin/purchases`: every user's purchase rows, filtered by any of `userId`,
  `provider`, `channel`, `productKey` and `live` (`true`: not ended; `false`: ended), combined
  with "and", newest `created_at` first, in pages (`limit` 1 to 100, default 50; `offset`,
  default 0). It answers `{ purchases, total }`, `total` being the count of the filtered rows.
- `GET /subscriptions/admin/user-purchases?userId=`: the user's entitlements now and every row of
  the user, each with its `history`: every line of the row, newest first (`occurred_at`, then
  `seq`). A user id that no user has SHALL get `404`.
- `GET /subscriptions/admin/history`: the history lines of every user, filtered by any of
  `userId` (the user the line names), `type`, `from` and `to` (on `occurred_at`, inclusive),
  newest first, in pages as above. It answers `{ lines, total }`; each line carries its row's
  `id`, `provider`, `channel` and `productKey`.

An admin purchase row SHALL be the row its user reads, plus `userId` and `createdAt`, with `can`
saying what the caller may do: `{ removeGrant }`, true for a grant row that is not ended when
`canManage` accepts the caller. A history line SHALL carry `id`, `purchaseId`, `userId` (the
user of its time), `type`, `actorId`, `reason`, `providerEventId`, `occurredAt` and `seq`.
Searching users by name or email is the project's: it owns the user list, and passes a
`userId`.

#### Scenario: Admin lists purchases with filters

- **WHEN** two users have App Store rows, one of them ended, and one user has a grant, and an
  admin lists purchases with `channel` `app_store` and `live` `true`
- **THEN** the answer holds only the live App Store row, with its `userId`, and `total` is 1

#### Scenario: Admin pages through purchases

- **WHEN** a user has three rows stored one after another, and an admin lists purchases with
  `limit` 2, then with `limit` 2 and `offset` 2
- **THEN** the first page holds the two newest rows, the second the oldest, and `total` is 3 on
  both

#### Scenario: Admin reads a user's purchases with their history

- **WHEN** a user has a subscription with `started` and `cancelled` lines and a grant, and an
  admin reads the user's purchases
- **THEN** the answer has the user's entitlements and both rows, the subscription's history is
  `cancelled` then `started`, and the grant row's `can.removeGrant` is true

#### Scenario: Purchases of an unknown user refused

- **WHEN** an admin reads the purchases of a user id that no user has
- **THEN** the answer is `404`

#### Scenario: Admin reads the history log

- **WHEN** two users each have history lines, and an admin reads the log, then reads it with
  `type` `granted`, then with `from` and `to` around one line's `occurred_at`
- **THEN** the first answer has every line, newest first, each with its row's `provider`; the
  second only the `granted` lines; the third only that line; each `total` counts its lines

#### Scenario: Reader reads and changes nothing

- **WHEN** a user that `canRead` accepts and `canManage` refuses reads the three routes, and
  then tries to give and to remove a grant
- **THEN** each read answers `200`, a grant row's `can.removeGrant` is false, and both changes
  answer `403` and write nothing

#### Scenario: Admin reads refused without permission

- **WHEN** a signed-in user that neither `canRead` nor `canManage` accepts calls each of the
  three read routes
- **THEN** every answer is `403`

### Requirement: The project hears about access changes

After a write that changes a user's set of entitlements, the core SHALL call the project's
`hooks.onAccessChange(userId, accessNow)` with the user's id and the user's full current list of
entitlements, read after the write. When other writes change the list while the hook runs, the
core SHALL read it again and call the hook again (up to 3 calls for one change), so the last call
carries the list as stored. The hook MAY so be called more than once for one change: the project
SHALL act on `accessNow` (set its state to it), never count calls. A write that leaves the set unchanged SHALL NOT call it. The write is committed before
the hook runs, so an error from the hook SHALL be logged with the user's id and SHALL NOT undo
or fail the write: the route answers its normal success and a queued event is `processed`. A
project that needs guaranteed delivery queues its own job from the hook. The product write at
plugin start is such a write: when it changes a product's entitlements, or adds or deletes a
mapping, the core SHALL compare the entitlements before and after of every user with a live row
of the products it changed, and call the hook for each user whose set changed.

#### Scenario: Access change calls the hook

- **WHEN** the writer creates a user's first live row for a product that gives `pro`
- **THEN** `onAccessChange` is called once with the user and `pro`

#### Scenario: Renewal does not call the hook

- **WHEN** the writer renews a live row and the user's entitlements stay the same
- **THEN** `onAccessChange` is not called

#### Scenario: Catalog change calls the hook

- **WHEN** a user has a live row of `pro_yearly`, which gives `pro`, and the plugin starts with
  `pro_yearly` giving `pro` and `signals`
- **THEN** `onAccessChange` is called once with the user, and `pro` and `signals`

#### Scenario: Two writes at once leave the hook with the stored access

- **WHEN** two writes for one user, one giving `pro` and one giving `signals`, run at once, and
  the first reads its list after the write before the second is saved
- **THEN** the last list the hook receives is `pro` and `signals`, the user's stored access

#### Scenario: Hook error does not fail the write

- **WHEN** `onAccessChange` throws after the writer creates a user's first live row
- **THEN** the write succeeds, the row is stored, and one warning names the user

#### Scenario: Hook called for saves made before a failure

- **WHEN** a read lists two purchases, the first gives `pro` and is saved, and the save of the
  second fails
- **THEN** `onAccessChange` is called once with the user and `pro`, and the write then fails with
  the save's error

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
