# Your own queries

[Back to the README](../README.md)

How to read the subscription tables from your own code.

You can read the core's tables with your own queries, for example to join them to your `user`
table, search by name or email, or pick who gets an email. The core exports its
tables, the join of a purchase to its product (`mapsPurchase`) and the access rule as a condition
(`purchaseGivesAccess({ acceptSandbox, now })`). `hasAccess` and
`listEntitlements` use the same condition, so your query always agrees with them.

**Only read from these tables.** Every write must go through the core. The example is for Postgres:

```ts
import { postgres as subs } from '@devmonks/subscriptions-core';
import { and, eq } from 'drizzle-orm';

// The users who have `pro` now.
const users = await db
  .selectDistinct({ id: user.id, email: user.email })
  .from(user)
  .innerJoin(subs.purchase, eq(subs.purchase.userId, user.id))
  .innerJoin(subs.providerProduct, subs.mapsPurchase)
  .innerJoin(subs.productEntitlement, eq(subs.productEntitlement.productId, subs.providerProduct.productId))
  .where(
    and(
      eq(subs.productEntitlement.entitlement, 'pro'),
      subs.purchaseGivesAccess({ acceptSandbox: env.APP_ENV !== 'production', now: new Date() }),
    ),
  );
```

- Join through `mapsPurchase` with an inner join: a purchase whose product has no mapping gives no
  access.
- Pass the same `acceptSandbox` as the plugin option.
- The core's `user_id` columns are `text`. Where the project's `user.id` is `uuid`, compare them as
  text, for example `` eq(subs.purchase.userId, sql`${user.id}::text`) ``.
- On SQLite and D1 the same exports are in `@devmonks/subscriptions-core/d1` (`purchase`, `providerProduct`, `productEntitlement`, `mapsPurchase`, `purchaseGivesAccess`).
