# API

[Back to the README](../README.md)

Every route the plugin adds, and the functions you can call from your server.

## Routes

All paths are under Better Auth's base path (default `/api/auth`). "Signed in" means a Better
Auth session; without one the answer is `401`. "Admin" means signed in and accepted by
`canManage`; "reader" means signed in and accepted by `canRead` or `canManage`; else the answer is
`403`. A `reason` is 1 to 500 characters; a missing or empty one is `400`.

| Route                                    | Who       | Body                                                        | Answers                                                                                                                                          |
| ---------------------------------------- | --------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POST /subscriptions/webhook/:provider`  | provider  | the provider's event                                        | `200` saved (a repeated event too, saved once); `401` the provider's check fails; `400` not an event with an id; `404` no such provider          |
| `POST /subscriptions/checkout`           | signed in | `{ provider, externalProductId }` (Paddle: `'paddle'` and a price id `pri_…`) | `200` `{ url }`, where the user pays; `404` no such provider, or the id is not mapped to an active subscription product; `422` the provider takes no payments; `409` see below; `503` |
| `POST /subscriptions/cancel`             | signed in | `{ purchaseId }`                                            | `200` `{ purchase }`: cancelled at the period end, or at once when a Paddle payment has failed; `404` not your row; `422`; `409`; `503` |
| `POST /subscriptions/change-product`     | signed in | `{ purchaseId, externalProductId }`                         | `200` `{ purchase }`; `404` not your row, or no such subscription product; `422`; `409`; `503` |
| `POST /subscriptions/preview-change`     | signed in | `{ purchaseId, externalProductId }`                         | `200` `{ preview }`, what that change would cost; nothing changes; `404`, `409` and `503` as for the change; `422` the provider cannot say it |
| `POST /subscriptions/manage`             | signed in | `{ purchaseId }`                                            | `200` `{ url }`, a new temporary link; `404` not your row; `422`; `409`; `503` |
| `POST /subscriptions/sync`               | signed in | none                                                        | `200` `{ entitlements, purchases }`; `429` after 10 calls a minute (counted in the database); `503` a provider is unavailable, nothing written for it |
| `GET /subscriptions/purchases`           | signed in | none                                                        | `200` `{ purchases }`: the caller's own rows                                                                                                     |
| `POST /subscriptions/admin/grant`        | admin     | `{ userId, product, endsAt?, reason }` (`endsAt` ISO 8601) | `200` `{ id }`; `404` no such user; `400` not a grant product, `endsAt` not in the future, or no reason; `409` the user already pays for that access |
| `POST /subscriptions/admin/remove-grant` | admin     | `{ purchaseId, reason }`                                    | `200` `{ id }`, the grant ended with `endReason` `admin`; `400` no live grant with this id (a second removal too), or no reason; `409` "The grant changed, read it again" |
| `GET /subscriptions/admin/products`      | admin     | none                                                        | `200` `{ products }`: every `provider_product` row                                                                                               |
| `POST /subscriptions/admin/set-price`    | admin     | `{ id, amount, currency }` (cents, any three-letter code such as `USD`) | `200` `{ product }`; `404` no such product row; `422` type `provider_action_not_supported` when the provider does not own prices |
| `GET /subscriptions/admin/purchases`     | reader    | query: `userId`, `provider`, `channel`, `productKey`, `live` (`true` or `false`), `limit` (1 to 100, default 50), `offset` | `200` `{ purchases, total }`: every user's rows that match, newest first; `total` counts them all |
| `GET /subscriptions/admin/user-purchases` | reader   | query: `userId`                                             | `200` `{ entitlements, purchases }`: the user's rows, each with its `history` (newest first); `404` no such user |
| `GET /subscriptions/admin/history`       | reader    | query: `userId`, `type`, `from`, `to` (ISO 8601, inclusive), `limit`, `offset` | `200` `{ lines, total }`: every user's history lines that match, newest first, each with its `purchase` (`id`, `provider`, `channel`, `productKey`) |

The five payment routes answer errors with a `type`. Screens act on `type`, never on the message.

| Status | `type`                          | Meaning                                                                                       |
| ------ | ------------------------------- | --------------------------------------------------------------------------------------------- |
| `422`  | `provider_action_not_supported` | The provider cannot do this. The message always reads "This provider does not sell subscriptions here.", also from `manage`, where it means the provider has no management page |
| `409`  | `already_subscribed`            | The user already pays for this access (the message names where)                               |
| `409`  | `email_not_verified`            | The email has a customer at the provider: the user must verify the email first                |
| `409`  | `customer_unavailable`          | That customer is archived at the provider: support                                            |
| `409`  | `customer_of_another_user`      | That customer belongs to another account: support                                             |
| `409`  | `checkout_in_progress`          | An earlier checkout could not be closed: try again shortly                                    |
| `409`  | `payment_failed`                | The charge for a plan change failed; nothing changed                                          |
| `409`  | `not_possible_now`              | The row or the provider does not allow it now                                                 |
| `503`  |                                 | A provider did not answer. The change may have happened: call sync before trying again        |

Giving a grant again while the user has a live one moves that grant's end; it never makes a
second row. Without `endsAt` a grant has no end.

The admin reads filter by `userId`, not by name or email: the project owns its user list, so its
admin screen finds the user and passes the id. An admin purchase row is the row its user reads,
plus `userId` and `createdAt`, with `can: { removeGrant }` (true for a live grant when the caller
may manage). A history line has `id`, `purchaseId`, `userId` (the user of its time), `type`,
`actorId`, `reason`, `providerEventId`, `occurredAt` and `seq`.

Server only (not HTTP):

- `auth.api.sweep()`.
- `auth.api.hasAccess({ body: { userId, entitlement } })` answers `{ access }`;
  `auth.api.listEntitlements({ body: { userId } })` answers `{ entitlements }`. Use them for the
  project's own access checks.
- `auth.api.grantFromServer({ body: { userId, product, endsAt?, reason, actorId } })` and
  `auth.api.removeGrantFromServer({ body: { purchaseId, reason, actorId } })`: the grant routes
  for a command-line script, with no session. `actorId` (who acts, any non-empty text) goes on the
  history line; every other rule and answer is the route's.

### Rows that end, and a deleted user

A row's `endReason` is one of `expired` (it ran out, with no more specific reason), `refund`,
`cancelled` (the user turned off renewal and it ran out), `billing_error` (a renewal payment
failed), `plan_changed` (the user moved to another product) and `admin` (a grant was removed).
RevenueCat's come from the subscription's state, and from the `expiration_reason` or
`cancel_reason` of the webhook event that caused the read.

When Better Auth deletes a user, the core deletes that user's purchases, their history lines and
their customer links. A project that keeps a deleted user's row (a soft delete) keeps their
purchases too, until it deletes the user. A project that deletes user rows with its own SQL (a
purge job) never runs Better Auth's hook, so it calls the same deletion itself, server only:

```ts
await auth.api.deleteUserData({ body: { userId } }); // answers { deleted: true }
```

When Better Auth makes uuid user ids (`advanced.database.generateId: 'uuid'`), the queue takes an
id that is not a uuid (RevenueCat's `$RCAnonymousID:…`) as no user, and processes the event for
the other ids it names.

A webhook event that keeps failing keeps the message of its latest failure in
`provider_event.last_error`. An event of a provider that is no longer registered is set `failed`
at once.
