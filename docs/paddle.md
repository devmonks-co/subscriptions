# Paddle

[Back to the README](../README.md)

A step-by-step guide, from a new Paddle account to live payments.

Paddle sells web subscriptions for you: it is the seller, takes the card and handles sales tax.
It has two separate systems. **Sandbox** (test cards, no money) is at
`sandbox-vendors.paddle.com`; **live** is at `vendors.paddle.com`. Nothing is shared between them:
do steps 1 to 7 in the sandbox first, then repeat them in live (step 9).

You will collect these values:

| Value             | Looks like            | Where you get it            | Where it goes                                         |
| ----------------- | --------------------- | --------------------------- | ----------------------------------------------------- |
| API key           | `pdl_sdbx_apikey_…`   | step 2                    | server secret `PADDLE_API_KEY`                        |
| Webhook secret    | `pdl_ntfset_…`        | step 6                    | server secret `PADDLE_WEBHOOK_SECRET`                 |
| Client-side token | `test_…` (`live_…`)   | step 3                    | the checkout page's code (it is safe to publish)      |
| Price ids         | `pri_…`               | step 4                    | your price page, sent to the checkout route           |
| Checkout page     | a URL of your app     | step 5                    | the adapter's `checkoutUrl`                           |

Keep the two secrets out of the repository and out of chats. On Cloudflare Workers set them with
`npx wrangler secret put PADDLE_API_KEY` (and the same for `PADDLE_WEBHOOK_SECRET`); for a local
run put them in `.dev.vars`, which git must ignore.

## 1. Account

Sign up at `https://sandbox-vendors.paddle.com/signup`. A sandbox account needs no verification.

## 2. API key

Go to **My account > Settings > Authentication > API keys > New API key**. Tick exactly these
permissions (a `write` permission includes `read`):

| Permission                      | Used for                                      |
| ------------------------------- | --------------------------------------------- |
| `customer.write`                | making and finding the buyer                  |
| `transaction.write`             | making and closing checkouts, refunded payments |
| `subscription.write`            | reading, cancelling and changing subscriptions |
| `price.read`                    | the list of prices                            |
| `adjustment.read`               | refunds and chargebacks                       |
| `customer_portal_session.write` | the "Manage subscription" link                |

Nothing else. Copy the key: it is shown once. A key **expires** (90 days unless you choose
another date, one year at most). Note the date and replace the key before it, or every Paddle
call fails.

## 3. Client-side token

Same page, tab **Client-side tokens > New client-side token**. Copy it.

## 4. Products and prices

1. **Catalog > Products > New product** (for example "Pro").
2. Open it, **New price**, once for monthly and once for yearly. Choose "recurring" and set the
   maximum quantity to 1. A free trial, if any, is set here.
3. Give each price the custom data `store_identifier`, equal to a store identifier of the product
   you declare in the plugin (for example `pro_yearly`). This is how the two are matched. If the
   price form has a custom data field, add it there. If not, set it once with a second,
   short-lived key that has only `price.write` (revoke it afterwards):

   ```sh
   # live: https://api.paddle.com/prices/pri_REPLACE_ME
   curl -X PATCH https://sandbox-api.paddle.com/prices/pri_REPLACE_ME \
     -H "Authorization: Bearer $PADDLE_SETUP_KEY" -H 'Content-Type: application/json' \
     -d '{"custom_data": {"store_identifier": "pro_yearly"}}'
   ```

   Use the same identifiers in sandbox and live. Do not delete or rename an archived price's
   identifier: old subscribers keep their price. A price without one is skipped, and `sweep()`
   logs a warning that names it.

## 5. The checkout page

The checkout route answers your `checkoutUrl` with `?_ptxn=<transaction id>` added. That page
only has to load Paddle.js, which then opens the checkout by itself:

```html
<script src="https://cdn.paddle.com/paddle/v2/paddle.js"></script>
<script>
  Paddle.Environment.set('sandbox'); // remove this line for live
  Paddle.Initialize({
    token: 'test_REPLACE_ME', // the client-side token, never the API key
    checkout: { settings: { allowLogout: false } },
  });
</script>
```

`allowLogout: false` is required. Without it the buyer can change the email in the checkout; the
payment then lands on a customer linked to nobody, and the buyer has paid without access. Do not
redirect or strip the query string on this page.

Then in Paddle, **Checkout > Checkout settings > Default payment link**: enter this page's address
and save. Paddle refuses to create any checkout without it. It does not accept `localhost`; in the
sandbox any other domain works without approval (use the tunnel address of step 7).

When the payment is done the access is not there yet. The page the buyer lands on calls
`POST /subscriptions/sync` at most every 6 seconds until the entitlement appears, and waits on a
`429`.

## 6. Plugin, webhook and payment recovery

Add the adapter (copy `paddle.tgz` into your project first, see [Install](install.md)):

```ts
import { paddle } from '@devmonks/subscriptions-paddle';

paddle({
  account: 'paddle_sandbox', // 'paddle_live' for live: the two must differ
  environment: 'sandbox', // or 'live'
  apiKey: env.PADDLE_API_KEY,
  webhookSecret: env.PADDLE_WEBHOOK_SECRET,
  checkoutUrl: env.PADDLE_CHECKOUT_URL, // the page of step 5
});
// and, among `products`:
// { key: 'pro_yearly', kind: 'subscription', interval: 'year', storeIdentifiers: ['pro_yearly'], entitlements: ['pro'] }
```

A key of the other environment stops the plugin at start. Set `acceptSandbox: true` where the
sandbox is used and `false` in production. `sweep()` must run (see [Configuration](configuration.md#run-sweep-on-a-schedule)): it reads Paddle's
prices and handles the webhooks. Until its first run, checkout answers `404`.

In Paddle, **Events > Notifications > New destination**: type "URL", address `https://<your app>/api/auth/subscriptions/webhook/paddle`,
and tick these events:

- `subscription.created`, `subscription.updated`, `subscription.activated`
- `subscription.past_due`, `subscription.paused`, `subscription.resumed`, `subscription.canceled`
- `adjustment.created`, `adjustment.updated`
- `price.created`, `price.updated`, `product.updated` (for `onCatalogChange`)

Save, then open the destination (**Edit destination**) and copy its **secret key** into
`PADDLE_WEBHOOK_SECRET`.

In **Retain > Payment recovery**, under **Subscription Status**, choose **14 days** and **cancel**.
The adapter gives a user with a failed renewal 14 days of access, so the two must match.

## 7. Local testing with a tunnel

Paddle cannot reach your computer by itself. A tunnel gives it a public address:

1. Start the app (for a Worker, `npx wrangler dev`, port 8787).
2. In a second terminal, `cloudflared tunnel --url http://localhost:8787` (or `ngrok http 8787`).
   It prints an `https://…` address. Use the port of the server that serves the checkout page and
   `/api/auth`.
3. Put `<that address>/api/auth/subscriptions/webhook/paddle` in the notification destination, and
   `<that address>/<checkout page>` in the default payment link.
4. `checkoutUrl` may be the `localhost` page. If checkout answers `503` and the log names a
   checkout URL or domain error, use the tunnel address. Sign in on the same address you pay on.
5. Run `sweep()`. For a Worker: `npx wrangler dev --test-scheduled`, then open
   `http://localhost:8787/__scheduled`.

The address changes when the tunnel restarts. Update both addresses from item 3 of this list then.

For tests only: `paddle({ baseUrl })` sends every call the adapter makes to a fake Paddle instead,
for an end-to-end test that cannot stub `fetch`. It takes an `https` address, or `http` on
localhost. Leave it out everywhere else.

## 8. Test in the sandbox

Use any name and a future expiry date. `4242 4242 4242 4242` pays; `4000 0000 0000 0002` is
declined; `4000 0027 6000 3184` pays first and fails later (to see a failed renewal). Check each:

- a purchase gives the entitlement;
- "Manage subscription" opens Paddle's page;
- a plan change, then a cancel (access stays until the period end);
- a refund in the dashboard (sandbox approves it within about 10 minutes) removes access.

If something fails, the server log shows `subscriptions: Paddle … failed: HTTP <status> <code>`.
`401` or `403` means a wrong or expired key, or a missing permission. Each delivery and its answer
are listed under the notification destination; `401` there means a wrong webhook secret.

## 9. Go live

In `vendors.paddle.com`:

1. Verify your account (**Get started**). Live payments are refused until Paddle has approved it.
2. **My account > Settings > Website approval**: add every domain that shows the checkout.
   `app.example.com` needs its own approval, beside `example.com`.
3. Repeat steps 2 to 6 with new values: key, token, products and prices (with their
   `store_identifier`), default payment link, destination and its secret, payment recovery.
4. In production set `environment: 'live'`, `account: 'paddle_live'`, the live `checkoutUrl`,
   `acceptSandbox: false`, and remove `Paddle.Environment.set('sandbox')`.
5. Buy once with a real card, check the access, then refund and cancel it.

## 10. Rules for running it

- **Refund, then cancel.** A full refund ends access, but Paddle keeps billing: whoever refunds in
  the dashboard cancels the subscription there too. A partial refund changes nothing. (After a
  chargeback Paddle cancels by itself.)
- **Cancel before you delete a user.** A deleted user keeps being billed. Before deleting, call
  `POST /subscriptions/cancel` for every row with `can.cancel`, and stop if a call fails.
- **Mobile apps** that also sell through the stores call sync and hide their paywall when the user
  already has the entitlement. The core refuses a second web checkout, but cannot stop Apple or
  Google from selling one.
- If someone pays in two places anyway, the log has one warning that names both rows: refund one.
- A plan change is charged at once ("you pay the difference now"). For a smaller plan nothing is
  charged, and Paddle keeps the unused part as credit for the next payments (measured in the sandbox
  on 30 December 2026). A plan change is not possible during a trial, while a payment is failing, or in the last 30 minutes before a renewal.
