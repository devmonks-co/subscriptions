## Context

The core and its rules are in
`openspec/changes/archive/2026-11-17-add-subscriptions-core/design.md`. One rule shapes this
change: no adapter applies a webhook's contents. The event names a customer, and the core copies
what `readState` says is true now.

Paddle facts below were read on developer.paddle.com on 21 Dec 2026. What the pages do not
settle is under "To verify against Paddle's docs before building".

## Goals / Non-Goals

**Goals:** web subscriptions through Paddle on Workers; billing routes NMI can reuse; nobody pays
twice through our API; no real calls and no keys in tests.

**Non-Goals:** see "Out of scope" in the proposal.

## Decisions

### D1. Groups

| Group                             | v1  | Why                                                           |
| --------------------------------- | --- | ------------------------------------------------------------- |
| `webhook`, `readState`            | yes | required                                                      |
| `catalog`                         | yes | maps Paddle's price ids, so nobody copies them by hand        |
| `billing`                         | yes | checkout, cancel, changeProduct                               |
| `managementLink` (new, optional)  | yes | payment-method update and customer portal                     |
| `pricing`, `catalogAdmin`         | no  | the dashboard does it; nobody needs it in our admin yet       |

`external_product_id` is Paddle's **price** id (`pri_…`), because monthly and yearly are two
prices of one Paddle product. The store identifier is the price's custom data
`store_identifier` (for example `pro_yearly`), so sandbox and live prices map to one declared
product. Archived prices are listed too: old subscribers keep their price.

We do not use Paddle's SDK. We need about ten calls, and the types come from Paddle's published
OpenAPI file through `openapi-typescript` and `openapi-fetch`, as for RevenueCat.

### D2. Billing arguments and results, neutral

```ts
type BillingAnswer<T> =
  | ({ status: 'ok' } & T)
  | { status: 'refused'; reason: RefusalReason } // the provider or the adapter says no
  | { status: 'unavailable' };

type RefusalReason =
  | 'email_not_verified' | 'customer_unavailable' | 'checkout_in_progress'
  | 'payment_failed' | 'not_possible_now';

interface PurchaseRef { customer: string; externalId: string }

billing: {
  checkout(input: {
    user: { id: string; email: string; emailVerified: boolean };
    customer: string | undefined; // the user's linked customer, if any
    externalProductId: string;
  }): Promise<BillingAnswer<{ customer: string; environment: 'sandbox' | 'production'; url: string }>>;
  cancel(purchase: PurchaseRef): Promise<BillingAnswer<{}>>; // at the period end
  changeProduct(purchase: PurchaseRef & { externalProductId: string }): Promise<BillingAnswer<{}>>;
  previewChange?(purchase: PurchaseRef & { externalProductId: string }): Promise<BillingAnswer<{ preview: ChangePreview }>>;
}
managementLink?(purchase: PurchaseRef & { fixPayment: boolean }): Promise<BillingAnswer<{ url: string }>>;
```

`cancel` and `changeProduct` answer no new state. The core reads the customer again and writes
through the one writer, so there is still one way to change a row. `managementLink` stays outside
`billing`: a provider may bill without having a portal.

| Route (signed in)                    | Body                              | Answer         |
| ------------------------------------ | --------------------------------- | -------------- |
| `POST /subscriptions/checkout`       | `{ provider, externalProductId }` | `{ url }`      |
| `POST /subscriptions/cancel`         | `{ purchaseId }`                  | `{ purchase }` |
| `POST /subscriptions/change-product` | `{ purchaseId, externalProductId }` | `{ purchase }` |
| `POST /subscriptions/manage`         | `{ purchaseId }`                  | `{ url }`      |

- `404`: not the caller's row, or a price not mapped to an active declared subscription product.
- `422` `provider_action_not_supported`: the provider cannot do it.
- `409`, with a `type`: the row's state or the provider refuses, or `already_subscribed`.
- `503`: a provider cannot be reached. After a `503` the screen calls sync before it tries again,
  because a timed-out change may have happened. The core never repeats a billing call by itself.

The checkout names a price, not a product: one product may have several prices (one per
currency, as for NMI). The project's price page knows the price id anyway, to show Paddle's
localized price.

### D3. Tying a Paddle customer to the user

1. The user has a linked customer: use it.
2. Else create a Paddle customer with the user's email. The core links it to the user **before**
   it answers the checkout URL, so the first webhook already finds the user.
3. Paddle keeps emails unique, so creating may answer `409 customer_already_exists`. The adapter
   then takes that customer only when the user's email is verified, or when the customer's custom
   data holds this user's id. Otherwise anyone could sign up with a stranger's address and receive
   that person's subscription. The adapter writes that id when it makes the customer, so a
   checkout that failed after it can be tried again; only the API key and the dashboard can set a
   customer's custom data.
4. A customer already linked to another user is never moved: the core answers `409`.

The transaction carries the user id in `custom_data`, for a person looking in the dashboard. The
code never trusts it: a browser can change custom data on an open checkout.

The project's checkout page must set `allowLogout: false`. Otherwise the buyer can change the
email in the checkout, and the payment lands on a customer nobody is linked to: its event ends as
`unknown_user`, and the buyer has paid without access.

### D4. Webhook

- **Signature:** the header `Paddle-Signature` is `ts=…;h1=…`. The signature is HMAC-SHA256, in
  hex, of `ts`, a colon and the raw body, with the destination's secret. `crypto.subtle.verify`
  compares in constant time. Any one of several `h1` values may match (Paddle says it may add
  secret rotation, and then sends more than one).
- **Replay tolerance: 5 minutes** either way. Paddle's own SDK uses 5 seconds. A replay does no
  harm here: an event id is saved once, and an event only causes a fresh read. Five seconds
  would instead lose real events when a clock is off. A live destination retries for days, so
  this rests on a new `ts` for every attempt, which the docs do not state (item 7 below).
- **`eventId`** is `event_id`. It is the same on every retry; `notification_id` is not used.
- **`customersIn`** is `data.customer_id`. Any other event names nobody and is `ignored`.
- **Catalog events:** `price.created`, `price.updated` and `product.updated` change the catalog.
  The route calls `hooks.onCatalogChange` at once, and `sweep()` calls it again from the saved
  event, so a hook that failed is retried by the queue. `sweep()` does these events last and gives
  each call 30 seconds, so a hook that hangs holds up no purchase.
- **Events to switch on:** `subscription.created`, `subscription.updated`,
  `subscription.activated`, `subscription.past_due`, `subscription.paused`,
  `subscription.resumed`, `subscription.canceled`, `adjustment.created`, `adjustment.updated`,
  `price.created`, `price.updated`, `product.updated`.

Paddle wants an answer within 5 seconds and does not promise an order. The route only saves, and
order does not matter to a read of the current state. The effect lands at the next `sweep()`, so
the page after payment calls sync until the entitlement appears.

### D5. `readState`

It lists the customer's subscriptions (every status, every page) and refund and chargeback
adjustments, then the transactions of the approved ones. An id that is not a Paddle customer id
(`ctm_…`) answers `unknown_customer` without a call: sync tries the user's own id when there is no
link.

| Paddle                               | Access ends                          | `will_renew`                          | Other                             |
| ------------------------------------ | ------------------------------------ | ------------------------------------- | --------------------------------- |
| `active`                             | period end + 24 hours                | true                                  |                                   |
| `trialing`                           | period end + 24 hours                | true                                  | `trial_ends_at` from the item     |
| either, scheduled to cancel or pause | the change's `effective_at`          | false                                 |                                   |
| `past_due`                           | start of the unpaid period + 14 days | true; false if set to cancel or pause | `billing_issue` true (question 1) |
| `paused`                             | `paused_at`                          | only if it is scheduled to resume     | not ended                         |
| `canceled`                           | `canceled_at`                        | false                                 | `ended_at` is `canceled_at`       |

- **Why + 24 hours:** Paddle charges at the period end, not before it as the stores do. Without a
  margin every paying user would lose access for some minutes at each renewal. A cancelled
  subscription gets no margin.
- **No billing period:** Paddle answers `current_billing_period` as null for `paused` and
  `canceled`, so those rows have no period start or end.
- **`past_due`** stores the start of the unpaid period as `period_end` (paid until then), so no
  false `renewed` line is written. A scheduled cancel that comes earlier than the 14 days wins.
- **Grace line:** the writer today sees any access past the period end as grace. With the
  24-hour margin it would never write `grace_started` for Paddle, so the writer now also asks
  for a billing issue. That is what its spec already says.
- **Full refund or chargeback** of the current period's payment (`approved`): access ends at that
  time. The row is **not** ended while Paddle still bills, so the user can still cancel and
  cannot buy a second one. Partial, pending, rejected and reversed adjustments change nothing.
- **Which payment:** the transaction of an adjustment covers the current period when its
  `billing_period` starts where the subscription's current one does, so a plan change's own charge
  does not. For a canceled subscription it is the period that holds `canceled_at`. It is a full
  refund when the adjustment's total reaches the transaction's `grand_total` (item 4: not `type`).
  The approval time is the adjustment's `updated_at`. That the two periods start at the same
  instant is for the sandbox to confirm.
- **A refund alone does not stop billing.** Whoever refunds in the dashboard also cancels there.
  After a chargeback Paddle cancels the subscription itself.
- **End reason:** `refund` when the last period was refunded or charged back, else `expired`.
  The subscription does not say why it was cancelled; the `cancelled` history line, written when
  renewal was turned off, does.

### D6. Upgrade and downgrade

`changeProduct` replaces the subscription's one item with the new price, with
`proration_billing_mode: prorated_immediately` and `on_payment_failure: prevent_change`. The
change is immediate both ways, and a failed charge changes nothing (`409 payment_failed`). This
mode is allowed between monthly and yearly; the "next billing period" modes are not.

`previewChange` asks Paddle's preview of the same change, so a screen can show the cost first. It is
optional in `billing`: a provider that cannot say the cost leaves it out, and the route answers `422`.

Paddle refuses changes while `past_due`, and changes and cancels within 30 minutes of the next
billing date. So `can.changePlan` is false for a billing issue, and the 30-minute case answers
`409 not_possible_now`. In a trial the adapter refuses too, since Paddle's pages disagree (below).

### D7. Portal and payment update

Paddle's portal links carry a temporary token and must not be stored. So a web row's `managedAt`
stays null, and the screen shows a button when `can.manageOnWeb` is true. The button calls
`POST /subscriptions/manage`, which makes a new portal session and answers its link: the
payment-method form when the row has a billing issue, else the subscription's page.
`can.fixPayment` is then true for a past-due Paddle row, with a `reason` to show.

### D8. Sandbox and live

`paddle({ account, environment, apiKey, webhookSecret, checkoutUrl })`, `environment` `'sandbox'` or
`'live'`. It picks the base URL and the row's environment (`sandbox` or `production`), and
`acceptSandbox` works as today. A key that says it is for the other environment
(`pdl_sdbx_` or `pdl_live_`) stops the plugin at start. Sandbox and live share nothing in Paddle:
keys, secrets, products and customers are separate, so give them different `account` names.

`checkoutUrl` is the project's page that loads Paddle.js. It goes on each transaction as
`checkout.url`, so one Paddle account serves a local run and a deployed one. A live account
accepts only approved domains; a transaction on any other answers `unavailable`, and the log line
names Paddle's error code.

The key needs: read on subscriptions, prices, adjustments, customers and transactions; write on
customers, transactions, subscriptions and customer portal sessions.

### D9. Two providers at once: what stops double payment

| Case                                       | What happens                                                                                                     |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| Pays in the app store, then opens web checkout | The core reads all the user's providers now and refuses: `409 already_subscribed`, naming where they pay.    |
| Pays on the web, then opens the app        | The app calls sync and hides its paywall when the user has the entitlement. The core cannot stop Apple or Google. |
| Two web checkouts in two tabs              | A new checkout first cancels the customer's unpaid ones in Paddle, so only the last can be paid.                |
| Both paid anyway                           | Access stays right (it is the later of the two). The core logs one warning naming both rows; support refunds one. |

The guard refuses when a paid row (not a grant) shares an entitlement with the wanted product
and either gives access now, or is not ended and will renew or has a billing issue. With
`acceptSandbox` false, a sandbox row counts neither here nor for the warning: it costs nothing,
so nobody can pay twice (a TestFlight buyer may still buy on the web). If one
provider cannot be read, checkout answers `503`. A paused subscription does not block a new one:
Paddle bills nothing while it is paused.

### D10. Tests

A fake Paddle in `packages/paddle/test/support/`: it holds customers, subscriptions, prices,
transactions and adjustments, and answers the adapter's calls in Paddle's shapes, taken from the
examples in its docs. A call to any other host fails the test. It signs its own webhooks with a
made-up secret. The core's routes are tested with a fake provider on every dialect. The signature
check also runs once inside workerd (Miniflare is already used for D1).

## Risks / Trade-offs

- **Paddle's rate limit is 240 requests a minute per IP address**, and Workers may share
  addresses. A `429` answers `unavailable`, and the event is tried again later.
- **Two checkouts at the same instant** can still both be paid. The warning in D9 shows it.
- **An email reused by another user** (A changes email, B signs up with the old one) blocks B's
  checkout until support steps in. That is safer than giving B the purchases of A.
- **A deleted user keeps being billed** unless the subscription is cancelled first (question 8).

## To verify against Paddle's docs before building

Not stated in the pages read, or stated in two ways. Task 1.1 checks each one in the docs or the
sandbox, and corrects this design where needed.

1. While `past_due`, is `current_billing_period` the unpaid period? D5 depends on it.
   **Yes, by the docs' examples** (read 22 Dec 2026): the `subscription.past_due` example's
   period starts when the renewal fails, and a cancel scheduled then waits until "the unpaid
   billing period ends". No page states it as a rule: confirm in the sandbox.
2. Plan change in a trial: a guide allows it with `do_not_bill`; the error page says items cannot
   be added or removed in a trial.
3. A downgrade with `prorated_immediately`: is the difference kept as credit for later bills?
   **Yes** (measured in the sandbox, 30 Dec 2026): nothing is charged, and the difference is a credit
   that pays the next payments, also a later change.
4. Does a full refund made in the dashboard have type `full`?
   **Not settled.** The API takes `full` or `partial`, but the dashboard steps ask for an amount
   for each item and do not say which type results. Task 6.1 must not rely on `type` until the
   sandbox shows it.
5. Does a checkout link work for a transaction with a customer but no address yet?
6. What happens when a transaction is cancelled while the buyer is paying it?
7. Is `ts` in the signature new on every retry? If not, the 5-minute limit rejects retries.
   **Not settled.** A live destination gets up to 60 attempts over days; a sandbox one gets 3
   within about two minutes, so compare `ts` between two of those attempts: acceptance alone
   proves nothing there.
8. Can price custom data be set in the dashboard, or only through the API?
9. How soon after payment does the subscription show up in the list?
   **Not settled.** Paddle creates the subscription when the transaction is `completed`,
   asynchronously, and gives no time. D4's sync until the entitlement appears covers any delay.
10. May Paddle's OpenAPI file be copied into this repository (its licence)?
    **Yes:** the repository `PaddleHQ/paddle-openapi` is under Apache 2.0, so
    `packages/paddle/openapi/` holds the part the adapter uses, with that licence. The file's own
    `info.license` field names Paddle's terms of service instead: for the owner to note.
11. How Paddle pays out to a seller in Bangladesh, and what its account check asks for. The
    supported-countries page does not say. **Check this first: it can stop the whole plan.**

## Questions for the owner

1. **How long does access last when a renewal fails?** Proposed: 14 days. Set Paddle's Payment
   Recovery to 14 days, then cancel. (Paddle's default is up to 30 days.)
2. **Does a downgrade happen now or at the period end?** Proposed: now, with the unused part
   counted. Paddle has no built-in downgrade at the period end.
3. **Show the exact charge before a plan change?** Proposed: not in v1; the screen says "you pay
   the difference now". A preview is a small change later. **Done since** (task 9.7).
4. **Does a full refund end access at once?** Proposed: yes. A partial refund changes nothing.
5. **If a user still ends up paying in both places?** Proposed: a warning, and support refunds
   one. We never cancel by ourselves.
6. **If RevenueCat is down, should web checkout stop too?** Proposed: yes. A lost minute is better
   than a double charge.
7. **Can a user undo a cancel?** Proposed: not in v1. They keep access to the end, then buy again.
8. **A user deletes their account while subscribed?** Proposed: the project calls cancel before
   it deletes the user, and the README says so.
