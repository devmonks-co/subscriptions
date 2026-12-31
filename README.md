# Subscriptions for Better Auth

Sell subscriptions on the web and in mobile apps, and always know who has access to what.

This is a [Better Auth](https://www.better-auth.com) plugin. It listens to Paddle and RevenueCat, keeps every purchase in your own database, and answers one simple question: **does this user have access?**

```ts
const { access } = await auth.api.hasAccess({
  body: { userId: user.id, entitlement: 'pro' },
});
```

It doesn't matter whether the user paid on your website, in the App Store or on Google Play. You ask the same question and get the same kind of answer.

## What you get

- **One place for access.** Web and app store purchases end up in the same tables.
- **Checkout, cancel and change plan** for web subscriptions, including what a plan change will cost.
- **Double payment protection.** A user who already pays for the same access can't start a second web checkout.
- **Free access by hand.** Admins can give someone a plan and take it back, with a reason and a history.
- **Stays up to date.** Around each renewal, a background job checks the real state with the provider, even if a webhook got lost.
- **Button states for your screens.** Each purchase says what the user can do with it, such as cancel or fix a payment.
- **Your database.** Works with Postgres, SQLite and Cloudflare D1, through Drizzle.

## Packages

| Package | What it does | Status |
| --- | --- | --- |
| `@devmonks/subscriptions-core` | The plugin: tables, routes and access checks. You always need this one. | Ready |
| `@devmonks/subscriptions-paddle` | Web subscriptions through Paddle | Ready |
| `@devmonks/subscriptions-revenuecat` | App Store and Google Play purchases through RevenueCat | Ready |
| `@devmonks/subscriptions-nmi` | Web payments through NMI | Not built yet, don't use it |

These packages are new, so expect some changes before version 1.0.

## Quick start

**1. Install the packages:**

```sh
npm install @devmonks/subscriptions-core @devmonks/subscriptions-paddle
```

Then create the tables. The [install guide](docs/install.md#create-the-tables) shows how.

**2. Add the plugin.** Say what you sell and what each product unlocks:

```ts
import { betterAuth } from 'better-auth';
import { subscriptions } from '@devmonks/subscriptions-core';
import { paddle } from '@devmonks/subscriptions-paddle';

export const auth = betterAuth({
  // ...your Better Auth options
  plugins: [
    subscriptions({
      db, // your Drizzle database
      providers: [
        paddle({
          account: 'paddle_sandbox',
          environment: 'sandbox',
          apiKey: env.PADDLE_API_KEY,
          webhookSecret: env.PADDLE_WEBHOOK_SECRET,
          checkoutUrl: env.PADDLE_CHECKOUT_URL,
        }),
      ],
      products: [
        {
          key: 'pro_monthly',
          kind: 'subscription',
          interval: 'month',
          storeIdentifiers: ['pro_monthly'],
          entitlements: ['pro'], // what the user gets
        },
      ],
      acceptSandbox: true, // test purchases give access; use false in production
    }),
  ],
});
```

**3. Run the background job every few minutes.** Webhooks are saved when they arrive, and this job handles them:

```ts
await auth.api.sweep();
```

**4. Check access** with `hasAccess`, as shown at the top.

To take a real test payment, follow the [Paddle guide](docs/paddle.md).

## Words you will see

| Word | Meaning |
| --- | --- |
| **Provider** | The service that takes the money: Paddle or RevenueCat |
| **Product** | Something you sell, such as `pro_monthly` |
| **Entitlement** | What the user gets, such as `pro`. Several products can give the same one. |
| **Grant** | Access an admin gives by hand, without a payment |
| **Sweep** | The background job that handles webhooks and checks for changes |

## Guides

- [Install](docs/install.md): add the packages and create the tables, including on Cloudflare D1
- [Configuration](docs/configuration.md): products, providers, options and the background job
- [Paddle](docs/paddle.md): from a new account to live payments
- [API](docs/api.md): every route and server function
- [Building your screens](docs/screens.md): which buttons and messages to show
- [Your own queries](docs/queries.md): read the tables from your own code

## Work on this repo

You need Bun 1.4, Node 22 and Docker. Docker runs Postgres for the tests.

```sh
bun install
bun run build
bun run typecheck
bun run lint
bun run test
```

The exact behaviour is written down in [`openspec/specs/`](openspec/specs/). If you change what the code does, change the spec too.

## Release

1. Run `bash scripts/version.sh set 0.2.0` with the new version, then commit and merge to `main`.
2. Tag that commit: `git tag v0.2.0 && git push origin v0.2.0`.

GitHub Actions runs all the checks and publishes the packages to npm.

## Licence

[MIT](LICENSE)
