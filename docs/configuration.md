# Configuration

[Back to the README](../README.md)

How to set up the plugin, your products and your payment providers, and how to run the background job.

## Set up the plugin

```ts
import { betterAuth } from 'better-auth';
import { subscriptions } from '@devmonks/subscriptions-core';
import { revenueCat } from '@devmonks/subscriptions-revenuecat';

export const auth = betterAuth({
  // ...your Better Auth options
  plugins: [
    subscriptions({
      db, // your Drizzle database: Postgres, SQLite on better-sqlite3, or D1
      providers: [
        revenueCat({
          account: env.REVENUECAT_PROJECT_ID,
          projectId: env.REVENUECAT_PROJECT_ID,
          apiKey: env.REVENUECAT_API_KEY,
          webhookAuth: env.REVENUECAT_WEBHOOK_AUTH,
        }),
      ],
      products: [
        {
          key: 'pro_monthly',
          kind: 'subscription',
          interval: 'month',
          storeIdentifiers: ['pro_monthly', 'pro_monthly:monthly'],
          entitlements: ['pro'],
        },
        {
          key: 'pro_yearly',
          kind: 'subscription',
          interval: 'year',
          trialDays: 7,
          storeIdentifiers: ['pro_yearly', 'pro_yearly:annual'],
          entitlements: ['pro'],
        },
        { key: 'admin_pro', kind: 'grant', entitlements: ['pro'] },
      ],
      hooks: {
        onAccessChange: async (userId, accessNow) => {
          await setChatRole(userId, accessNow.includes('pro') ? 'pro' : 'member');
        },
      },
      acceptSandbox: env.APP_ENV !== 'production',
      canManage: (user) => isAdmin(user),
      readSchedule: { leadMinutes: 60 }, // optional, see below
    }),
  ],
});
```

The plugin won't start if a provider lacks `webhook` or `readState`, if two providers
share an `id`, if a provider's `id` is `admin` (kept for grants), if two products list the
same store identifier, or if `readSchedule` is not valid.

### Providers

`revenueCat({ account, projectId, apiKey, webhookAuth })`:

- `account` names the RevenueCat project in the core's rows. It is part of the row key, so a
  staging and a production project cannot collide. `projectId` is the API's project id (`proj…`).
- `apiKey` is a version 2 secret key with read access to customer information and to products
  (`project_configuration:products:read`). Without products read, every catalog read fails, and
  the `sweep()` log names the HTTP status (`403`).
- `webhookAuth` is the exact `Authorization` value set on the webhook in RevenueCat's dashboard.
  The webhook URL is `<base path>/subscriptions/webhook/revenuecat`.
- In the app, set RevenueCat's app user id to the Better Auth user id. Set RevenueCat's restore
  behaviour to "Transfer to new App User ID".

`paddle({ account, environment, apiKey, webhookSecret, checkoutUrl })`: see [Paddle](paddle.md).

Do not register `nmi(...)` yet. Its stubs throw, so its catalog read fails on every `sweep()`.

### Products

Each product has a `key`, a `kind` (`subscription`, `one_time` or `grant`), an optional
`interval` (`month` or `year`), an optional `trialDays`, and its `entitlements`.
`storeIdentifiers` lists the store's product ids (`pro_yearly`, and `pro_yearly:annual` for
Google Play). `sweep()` matches them with RevenueCat's product list and Paddle's prices (their
`store_identifier`) and writes the mappings, so RevenueCat's `prod…` and Paddle's `pri_…` ids are
never copied by hand.

Products are written at start, only when the declarations differ from what is stored, so building
the plugin for every request writes nothing. A failed write is logged and does not stop the plugin:
sessions and sign-in keep working, and the subscription routes, the grant calls and `sweep()` try
it again. A product you stop declaring becomes inactive (old purchases keep
it), and an entitlement you remove from a product is removed from it. A `grant` product is what
an admin gives by hand.

### Options

| Option          | Default        | Meaning                                                                                                 |
| --------------- | -------------- | ------------------------------------------------------------------------------------------------------- |
| `acceptSandbox` | `false`        | Sandbox purchases are always stored, but give access only when `true`. Keep `false` in production.      |
| `canManage`     | nobody         | `(user) => boolean \| Promise<boolean>`: who may give and remove grants, list products and set prices. |
| `canRead`       | nobody         | `(user) => boolean \| Promise<boolean>`: who may read every user's purchases and history and change nothing (a moderator). `canManage` may read too. |
| `readSchedule`  | each field set | When `sweep()` reads a row (below).                                                                     |

`readSchedule` fields:

| Field               | Default | Meaning                                                                                    |
| ------------------- | ------- | ------------------------------------------------------------------------------------------ |
| `leadMinutes`       | 60      | A row is read once this long before its access ends.                                       |
| `minGapMinutes`     | 60      | The shortest gap between reads after a row's end. The gap doubles from here.               |
| `maxGapMinutes`     | 1440    | The longest gap between those reads.                                                       |
| `windowDays`        | 30      | Rows whose access ended longer ago than this are not read and not reported.                |
| `missingGapMinutes` | 60      | A row the provider stops listing ends only at a read this long after it was first missing. |

A value that is negative or not a finite number, or `minGapMinutes` above `maxGapMinutes`, stops
the plugin from starting. With the defaults, a row is read once 60 minutes before its access
ends. If it stays unrenewed, it is read again at its end, then about 1, 2, 4, 8, 16 and 32 hours
after it, then once a day until 30 days after its end.

### `onAccessChange(userId, accessNow)`

Runs after a user gains or loses access to something. `accessNow` is the user's full
current list (empty when they lost all access). It doesn't run when nothing changed for the user, for
example on a renewal.

- **It may be called more than once for one change** (up to 3 times, when other writes move the
  list meanwhile). Act on `accessNow`: set your state to it. Never count calls.
- **Delivery is not guaranteed.** The write is committed first; an error from the hook is logged
  and does not fail the write. A loss of access that `sweep()` finds is reported at most once.
  When you need guaranteed delivery, queue your own job from the hook and do the work there.

### `onCatalogChange({ provider, account, event })`

Called when a provider's webhook says its products or prices changed (Paddle's `price.created`,
`price.updated`, `product.updated`), as `hooks.onCatalogChange`. The webhook route calls it at once,
after the signature check, so keep it short: Paddle waits 5 seconds for an answer. `sweep()` calls
it again from the saved event, after its other work, gives it 30 seconds, and retries it while it
throws or takes longer, so **it is called more than once**:
read the catalog and save what it says.

```ts
const paddleProvider = paddle({ /* ... */ }); // registered in `providers`

async function savePrices() {
  for (const { externalProductId, price } of (await paddleProvider.catalog?.listProducts()) ?? []) {
    // price: { amount, currency, interval: { unit, count }, status: 'active' | 'archived' }
    await saveMyPrice(externalProductId, price);
  }
}
// hooks: { onCatalogChange: savePrices }
```

`amount` is in the currency's smallest unit. It is the base price, without country overrides.
`catalog.listProducts()` throws when the provider cannot be read. RevenueCat lists no prices.

## Run `sweep()` on a schedule

`sweep()` is the background job that keeps your database in step with Paddle and RevenueCat.

```ts
// every few minutes, from the project's scheduler (BullMQ, a Workers cron, ...)
const { events, customers, failures } = await auth.api.sweep();
```

One run deletes events older than 90 days, processes the webhook events that are due, syncs each
provider's catalog, reads the customers whose rows are due, and reports access that ended by
time. The webhook route only saves an event; its effect lands at the next `sweep()`. So run it
every few minutes, and have the app call the sync route after a purchase. The answer counts the
events processed, the customers read, and the reads that failed (customer and catalog reads
together). One failing customer does not stop the others.
