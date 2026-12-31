# @devmonks/subscriptions-paddle

Sell web subscriptions through Paddle: checkout, cancel, change plan, refunds and the customer portal.

```sh
npm install @devmonks/subscriptions-core @devmonks/subscriptions-paddle
```

Use it together with `@devmonks/subscriptions-core`.

```ts
import { paddle } from '@devmonks/subscriptions-paddle';

paddle({
  account: 'paddle_sandbox', // use another name for live, such as 'paddle_live'
  environment: 'sandbox', // or 'live'
  apiKey: env.PADDLE_API_KEY,
  webhookSecret: env.PADDLE_WEBHOOK_SECRET,
  checkoutUrl: env.PADDLE_CHECKOUT_URL, // your page that opens Paddle's checkout
});
```

The [Paddle guide](https://github.com/devmonks-co/subscriptions/blob/main/docs/paddle.md) goes from a new account to live payments.
