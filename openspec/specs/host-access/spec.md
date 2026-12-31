# host-access Specification

## Purpose

What a project that adopts the core reads and calls itself: the Postgres tables and the access rule as SQL, the user-data deletion, and user ids that are uuids.

## Requirements

### Requirement: Host access to the core's data

The core SHALL export, for Postgres, its tables, the join of a purchase to its product
(`mapsPurchase`) and the condition "this purchase row gives access now"
(`purchaseGivesAccess({ acceptSandbox, now })`), which SHALL be the code the access check and
the entitlement list run. Writes stay the core's only. The server-only call
`auth.api.deleteUserData({ body: { userId } })` SHALL delete what the user-delete hook deletes,
with the same code. Where Better Auth makes uuid user ids, the queue SHALL take an id that is not
a uuid as no user, and so still process the event for the other ids it names.

#### Scenario: Host query and hasAccess agree

- **WHEN** users have a live store row, a live grant, a row in grace, an ended row, a sandbox row
  with `acceptSandbox` false, or no row, and a host query selects the users with `pro` through
  the exported tables, join and condition
- **THEN** it selects exactly the users for whom `hasAccess` for `pro` answers yes

#### Scenario: deleteUserData removes only that user's data

- **WHEN** two users have purchases, history lines and billing customer links, and the server
  calls `deleteUserData` for one of them
- **THEN** that user's purchases, history lines and links are gone, and the other user's remain

#### Scenario: Event naming a RevenueCat anonymous id processed for the real user

- **WHEN** Better Auth makes uuid user ids, and a pending event names `$RCAnonymousID:…` and a
  real user's id
- **THEN** `sweep()` processes the event: it reads only the real user's customer and writes their
  purchase
