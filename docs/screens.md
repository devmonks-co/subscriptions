# Building your screens

[Back to the README](../README.md)

How to decide which buttons and messages to show.

Every row from the API has a `can` field that says what this user can do with it right now. Use it
to show or hide buttons, and never check the provider's name in your screens. The server checks
again on every call, so an old app version or a direct request gets `403`, `409` or `422`.

A product row, on an admin screen (some of its fields):

```json
{
  "id": "0193…",
  "provider": "revenuecat",
  "externalProductId": "prod3624ad9bf9",
  "productKey": "pro_yearly",
  "price": null,
  "can": { "edit": false, "setPrice": false, "archive": false },
  "reason": "Prices and products are managed in App Store Connect and Google Play",
  "managedAt": "https://app.revenuecat.com/projects/…/product-catalog/products/prod3624ad9bf9"
}
```

- `id`: the row that `set-price` takes.
- `can.edit`, `can.setPrice`, `can.archive`: enable each button only when it is true.
- `reason`: why the actions are off; show it beside the disabled buttons. A grant product's row
  says it is an admin grant.
- `managedAt`: a link to where the product is managed (RevenueCat's dashboard), or null.

A purchase row, on the app screen of its own user (some of its fields):

```json
{
  "channel": "app_store",
  "productKey": "pro_yearly",
  "accessEndsAt": "2026-12-01T10:00:00.000Z",
  "willRenew": true,
  "billingIssue": true,
  "price": null,
  "can": { "cancel": false, "changePlan": false, "manageInStore": true, "manageOnWeb": false, "fixPayment": true },
  "reason": "Your renewal payment failed. Update your payment in the App Store.",
  "managedAt": "https://apps.apple.com/account/subscriptions"
}
```

- `price`: what the subscriber is charged per renewal, `{ amount, currency }` (smallest unit), so an
  old price can be shown. Paddle rows have it, with tax, discount and country price; else null.
- `can.manageInStore`: a live App Store or Google Play row. Show "Manage in App Store" (or Google
  Play), linked to `managedAt`.
- `can.cancel`: a live web row of a provider that takes payments, and the row will renew. Show
  "Cancel". `can.changePlan`: a live web row of such a provider that will renew and has no billing
  issue. Show "Change plan". `POST /subscriptions/cancel` and `POST /subscriptions/change-product`
  serve them for every provider that takes payments.
- Before a plan change, show its cost: `POST /subscriptions/preview-change` answers
  `{ currency, payNow, tax, creditUsed, newCredit, renewsAt, renewal }`, amounts in the smallest unit.
  `payNow` is charged at once (0 for a smaller plan), `tax` is the tax in it, `creditUsed` is earlier
  credit that pays a part, `newCredit` is taken off the next payments. Ask each time the dialog opens.
- `can.manageOnWeb`: a live web row of a provider with its own management page (Paddle's customer
  portal). Show "Manage subscription". On a click, call `POST /subscriptions/manage` and open the
  `url`. The link is temporary: ask each time, never store or log it.
- `can.fixPayment`: the renewal payment is failing. Show `reason`. For a store row, link to
  `managedAt`, the store's subscriptions page. For a web row, `managedAt` is null: call
  `POST /subscriptions/manage`, which answers the payment-method page. Whether to stop new
  purchases meanwhile is the project's rule, not the core's.
- `managedAt`: the store's subscriptions page for every store row, else null. `reason` is null
  unless `fixPayment` is true.
- A grant row has every `can` false: only an admin removes it.
