# @devmonks/subscriptions-core

A Better Auth plugin that keeps track of subscriptions and tells you who has access.

```sh
npm install @devmonks/subscriptions-core
```

You always need this package. Add one more for each service that takes your payments:

- `@devmonks/subscriptions-paddle` for the web
- `@devmonks/subscriptions-revenuecat` for the App Store and Google Play

```ts
const { access } = await auth.api.hasAccess({
  body: { userId: user.id, entitlement: 'pro' },
});
```

Works with Postgres, SQLite and Cloudflare D1, through Drizzle.

[Quick start](https://github.com/devmonks-co/subscriptions/blob/main/README.md) · [Install](https://github.com/devmonks-co/subscriptions/blob/main/docs/install.md) · [Configuration](https://github.com/devmonks-co/subscriptions/blob/main/docs/configuration.md) · [API](https://github.com/devmonks-co/subscriptions/blob/main/docs/api.md)
