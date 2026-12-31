# @devmonks/subscriptions-revenuecat

Bring App Store and Google Play purchases into your own database through RevenueCat.

```sh
npm install @devmonks/subscriptions-core @devmonks/subscriptions-revenuecat
```

Use it together with `@devmonks/subscriptions-core`.

```ts
import { revenueCat } from '@devmonks/subscriptions-revenuecat';

revenueCat({
  account: env.REVENUECAT_PROJECT_ID,
  projectId: env.REVENUECAT_PROJECT_ID,
  apiKey: env.REVENUECAT_API_KEY,
  webhookAuth: env.REVENUECAT_WEBHOOK_AUTH,
});
```

This package reads purchases. Users still buy and cancel in the store, and you still manage prices there.

See [Providers](https://github.com/devmonks-co/subscriptions/blob/main/docs/configuration.md#providers) for the keys and dashboard settings you need.
