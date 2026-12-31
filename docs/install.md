# Install

[Back to the README](../README.md)

Add the packages to your project, then create the database tables.

## Add the packages

Install the core, plus the adapter for each service you use:

```sh
# web subscriptions with Paddle
npm install @devmonks/subscriptions-core @devmonks/subscriptions-paddle

# App Store and Google Play with RevenueCat
npm install @devmonks/subscriptions-core @devmonks/subscriptions-revenuecat
```

Your project also needs `better-auth`, `drizzle-orm` and `zod`. Most Better Auth projects that use
Drizzle already have them:

```sh
npm install better-auth drizzle-orm zod
```

### Update to a new version

1. Update all the `@devmonks/subscriptions-*` packages together. They always share one version.
2. Apply any new migrations before you deploy the new code. On D1, copy the new `.sql` files into your
   `migrations_dir` first. If you skip this, routes such as `sync` and `purchases` can answer `500`.

## Create the tables

The core has eight tables of its own: `product`, `product_entitlement`, `provider_product`, `purchase`,
`billing_customer`, `purchase_event`, `provider_event` and `sync_limit`. Don't use
these names for your own tables. The migrations come with the package, in `migrations/postgres` and
`migrations/sqlite`. Run them next to your own, with a separate migrations table:

```ts
import { migrate } from 'drizzle-orm/node-postgres/migrator';

await migrate(db, { migrationsFolder: './drizzle' }); // the project's own
await migrate(db, {
  migrationsFolder: 'node_modules/@devmonks/subscriptions-core/migrations/postgres',
  migrationsTable: '__subscriptions_core_migrations',
});
```

**The separate `migrationsTable` is required.** Drizzle only looks at the newest row in that table,
so two folders sharing one table would skip each other's files.

Better Auth's own tables (`user`, `session` and so on) don't change. Set them up as you already do.

You can use Postgres, SQLite with `better-sqlite3`, or Cloudflare D1 (below).

### Cloudflare D1

Pass your `drizzle-orm/d1` database as `db`. D1 uses the SQLite migrations and tables.

D1 has no interactive transactions, so the core groups its writes with `db.batch([...])` and checks
that two writers can't both change the same row. You don't need to do anything for this, but
**never write to the core's tables with your own queries**, because that skips those checks.

Apply the migrations with wrangler. Copy `migrations/sqlite/*.sql` from the package into the
project's `migrations_dir`, numbered after the project's own files (wrangler applies each file
once, by name), then `wrangler d1 migrations apply <database>`.

A Worker with a webhook and a cron that runs `sweep()` (`wrangler.toml` has the `DB` binding and
`[triggers] crons = ["*/5 * * * *"]`):

```ts
import { betterAuth } from 'better-auth';
import { drizzle } from 'drizzle-orm/d1';
import { subscriptions } from '@devmonks/subscriptions-core';
import { revenueCat } from '@devmonks/subscriptions-revenuecat';

interface Env {
  DB: D1Database;
  REVENUECAT_PROJECT_ID: string;
  REVENUECAT_API_KEY: string;
  REVENUECAT_WEBHOOK_AUTH: string;
  BETTER_AUTH_SECRET: string;
}

const createAuth = (env: Env) =>
  betterAuth({
    database: env.DB, // Better Auth's own tables, on D1 too
    secret: env.BETTER_AUTH_SECRET,
    plugins: [
      subscriptions({
        db: drizzle(env.DB),
        providers: [
          revenueCat({
            account: env.REVENUECAT_PROJECT_ID,
            projectId: env.REVENUECAT_PROJECT_ID,
            apiKey: env.REVENUECAT_API_KEY,
            webhookAuth: env.REVENUECAT_WEBHOOK_AUTH,
          }),
        ],
        products: [{ key: 'plus_yearly', kind: 'subscription', interval: 'year', trialDays: 7, storeIdentifiers: ['plus_yearly'], entitlements: ['plus'] }],
      }),
    ],
  });

export default {
  fetch: (request: Request, env: Env) => createAuth(env).handler(request),
  scheduled: (_event: ScheduledEvent, env: Env, ctx: ExecutionContext) => {
    ctx.waitUntil(createAuth(env).api.sweep());
  },
};
```

For your own queries on D1, use `@devmonks/subscriptions-core/d1`: the tables, `mapsPurchase` and
`purchaseGivesAccess`, as in [Your own queries](queries.md) for Postgres.
