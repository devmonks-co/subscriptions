## Why

A host app reads the core's Postgres tables with its own queries and deletes users with SQL, and its user ids may be uuids ([#19](https://github.com/devmonks-co/subscriptions-core/issues/19)).

## What Changes

- The core exports its Postgres schema, the purchase-to-product join and the access condition that `hasAccess` runs.
- `auth.api.deleteUserData` (server only) runs the body of the user-delete hook.
- On a host with uuid user ids, the queue takes an id that is not a uuid as no user.

## Capability

host-access
