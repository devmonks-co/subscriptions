# paddle-adapter Specification

## Purpose
How the Paddle adapter reads purchases and prices, checks webhooks, and sells, changes and cancels web
subscriptions.
## Requirements
### Requirement: The Paddle adapter is a drive provider that runs on Workers

`packages/paddle` SHALL export `paddle({ account, environment, apiKey, webhookSecret, checkoutUrl })`, a
provider with id `paddle` and the groups `webhook`, `readState`, `catalog` and `billing`, plus
`managementLink`. It SHALL use `fetch` and Web Crypto only, and no Node module. `environment` is
`sandbox` or `live`; it chooses Paddle's base URL and the environment of the rows (`sandbox` or
`production`). A key whose prefix names the other environment SHALL stop the plugin at start. A
timeout, a network failure, a `401`, a `403`, a `429` or a `5xx` SHALL answer `unavailable`,
with a log line that holds the path and status and no secret.

#### Scenario: Paddle's capabilities

- **WHEN** the Paddle adapter is registered
- **THEN** its capabilities are `listProducts`, `checkout`, `cancel` and `changeProduct`, and it is
  a drive provider

#### Scenario: Sandbox key with the live environment refused

- **WHEN** `paddle` is created with `environment` `live` and a key that starts with `pdl_sdbx_`
- **THEN** creating it throws an error that names the environment and not the key

#### Scenario: Paddle rate limit

- **WHEN** Paddle answers `429` to a read
- **THEN** `readState` answers `{ status: 'unavailable' }`

### Requirement: The base address can point at a fake

`paddle` SHALL accept an optional `baseUrl`, for tests only, and use it for every call in place of
Paddle's address for the environment. It SHALL accept only an `https` address, or `http` on
`localhost`, `127.0.0.1` or `[::1]`; anything else SHALL throw when the adapter is built.

#### Scenario: Every call at a given base address

- **WHEN** the adapter has `baseUrl` `http://localhost:4010` and reads, lists prices, checks out,
  changes a plan, cancels and asks for the portal link
- **THEN** every call goes to that address

#### Scenario: Paddle's own addresses by default

- **WHEN** a sandbox and a live adapter without `baseUrl` call Paddle
- **THEN** the calls go to `https://sandbox-api.paddle.com` and `https://api.paddle.com`

#### Scenario: Clear-text base address refused

- **WHEN** the adapter is built with `baseUrl` `http://paddle.example.com`
- **THEN** building it throws

### Requirement: The webhook signature is checked with Web Crypto

`verify` SHALL read `ts` and every `h1` from the `Paddle-Signature` header and accept the request
only when one `h1` is the HMAC-SHA256 (hex) of `ts`, a colon and the raw body, with the webhook
secret, and `ts` is at most 5 minutes from now. The comparison SHALL take constant time. A missing
or malformed header SHALL be refused. `eventId` SHALL be the event's `event_id`, and
`customersIn` its `data.customer_id`, or nobody when it has none.

#### Scenario: Signature checked inside workerd

- **WHEN** a correctly signed event is verified inside workerd
- **THEN** it is accepted

#### Scenario: Changed body refused

- **WHEN** one character of a signed body changes
- **THEN** the event is refused

#### Scenario: Old signature refused

- **WHEN** a correctly signed event has a `ts` 6 minutes ago
- **THEN** the event is refused

#### Scenario: Two signatures during a secret rotation

- **WHEN** the header has two `h1` values and only the second matches
- **THEN** the event is accepted

#### Scenario: Subscription event names its customer

- **WHEN** a `subscription.updated` event is parsed
- **THEN** its id is its `event_id`, and it names the one customer in `data.customer_id`

### Requirement: Paddle's subscriptions become neutral purchases

`readState` SHALL list the customer's subscriptions in every status, over every page, each as one
purchase with channel `web`, kind `subscription`, the subscription's id as `external_id` and its
item's price id as `external_product_id`. An id that is not a Paddle customer id SHALL answer
`unknown_customer` without a call. The state SHALL map as follows:

- `active` and `trialing`: will renew, with access until 24 hours after the period end;
  `trial_ends_at` is the item's trial end;
- with a scheduled cancel or pause: will not renew, with access until the scheduled time;
- `past_due`: a billing issue, `period_end` the start of the unpaid period, and access until 14
  days after it, or until a scheduled cancel that comes earlier;
- `paused`: not ended, with access until `paused_at`; will renew only when a resume is scheduled;
- `canceled`: ended at `canceled_at`.

`paused` and `canceled` subscriptions have no billing period at Paddle, so their purchases have no
`period_start` and no `period_end`.

#### Scenario: Active Paddle subscription

- **WHEN** Paddle lists an active monthly subscription
- **THEN** the purchase will renew, and its access ends 24 hours after the period end

#### Scenario: Paddle trial

- **WHEN** Paddle lists a subscription in a trial that ends in 7 days
- **THEN** the purchase has that trial end, and access until 24 hours after it

#### Scenario: Paddle subscription with a scheduled cancel

- **WHEN** Paddle lists an active subscription scheduled to cancel at the period end
- **THEN** the purchase will not renew, is not ended, and has access until exactly that time

#### Scenario: Past-due Paddle subscription

- **WHEN** Paddle lists a `past_due` subscription whose unpaid period began 3 days ago
- **THEN** the purchase has a billing issue and access for 11 more days, and is not ended

#### Scenario: Paused Paddle subscription

- **WHEN** Paddle lists a subscription paused yesterday, with no resume scheduled
- **THEN** the purchase is not ended, will not renew, and its access ended yesterday

#### Scenario: Canceled Paddle subscription

- **WHEN** Paddle lists a canceled subscription
- **THEN** the purchase is ended at `canceled_at` with `end_reason` `expired`

#### Scenario: Two pages of Paddle subscriptions

- **WHEN** Paddle answers a customer's subscriptions in two pages
- **THEN** `readState` answers the items of both

#### Scenario: Id that is not a Paddle customer

- **WHEN** `readState` is called with a Better Auth user id
- **THEN** it answers `{ status: 'unknown_customer' }` and calls nothing

### Requirement: A full refund or a chargeback ends access

`readState` SHALL read the customer's `refund`, `chargeback` and `chargeback_warning` adjustments.
When an `approved` one covers the full payment of a subscription's current period, access SHALL
end when it was approved. The purchase SHALL NOT be ended while Paddle's subscription is not
canceled. When the subscription is canceled and its last period was so refunded, the end reason
SHALL be `refund`. A partial, pending, rejected or reversed adjustment SHALL change nothing.

#### Scenario: Full refund of an active Paddle subscription

- **WHEN** the current period's payment of an active subscription is fully refunded and approved
- **THEN** the purchase has no access, is not ended, and will renew

#### Scenario: Refund waiting for approval

- **WHEN** the same refund is `pending_approval`
- **THEN** the purchase keeps its access

#### Scenario: Partial refund

- **WHEN** an approved partial refund exists for the current period's payment
- **THEN** the purchase keeps its access

#### Scenario: Chargeback on a canceled Paddle subscription

- **WHEN** Paddle canceled a subscription after a chargeback of its last payment
- **THEN** the purchase is ended with `end_reason` `refund`

#### Scenario: Chargeback reversed

- **WHEN** a chargeback of the current period's payment has status `reversed`
- **THEN** the purchase keeps its access

### Requirement: Checkout makes one Paddle customer and one open transaction

`billing.checkout` SHALL use the user's linked customer, or create one with the user's email and
the user id in its custom data. When Paddle says the email already has a customer, the adapter
SHALL use that customer only when the user's email is verified or the customer's custom data holds
this user's id (else `refused`, `email_not_verified`), and the customer is not archived (else
`customer_unavailable`). It SHALL then cancel the customer's `draft` and `ready`
transactions of origin `api`, and create one for the price, quantity 1, with the user id in its
custom data. It answers that transaction's checkout URL. When a cancel fails, it SHALL answer
`refused`, `checkout_in_progress`, and create nothing.

#### Scenario: First Paddle checkout

- **WHEN** a user with no linked customer checks out
- **THEN** one Paddle customer and one transaction exist, and the answer is its checkout URL

#### Scenario: Existing Paddle customer with a verified email

- **WHEN** Paddle already has a customer with the user's email, and the email is verified
- **THEN** the checkout uses that customer

#### Scenario: Existing Paddle customer with an unverified email

- **WHEN** Paddle already has a customer with the user's email that was not made for this user,
  and the email is not verified
- **THEN** the checkout is refused with `email_not_verified`, and no transaction is made

#### Scenario: Retry after a failed checkout with an unverified email

- **WHEN** a user with an unverified email checks out, Paddle makes the customer and then fails to
  make the transaction, and the user checks out again
- **THEN** the second checkout uses that customer and answers a checkout URL

#### Scenario: Second checkout replaces the first

- **WHEN** a user starts a second checkout before paying the first
- **THEN** the first transaction is canceled, and only the second can be paid

### Requirement: The project chooses the checkout page

Every transaction `billing.checkout` creates SHALL carry the adapter's `checkoutUrl` as its
`checkout.url`, so the checkout URL opens that page with `_ptxn` and the transaction's id. A local
run can then use its own address while production uses its domain.

#### Scenario: Checkout page of a local run

- **WHEN** the adapter has `checkoutUrl` `http://localhost:5173` and a user checks out
- **THEN** the answer is that address with the transaction's id in `_ptxn`

### Requirement: Cancel and plan change at Paddle

`billing.cancel` SHALL cancel from the next billing period, or immediately when the subscription is
`past_due` or `paused`. `billing.changeProduct` SHALL replace
the subscription's item with the new price, quantity 1, prorated and billed immediately, and SHALL
change nothing when the payment fails (`payment_failed`). A subscription in a trial SHALL be
refused with `not_possible_now`, and so SHALL any other `4xx` answer about the subscription's
state, such as a change within 30 minutes of the next billing date.

#### Scenario: Paddle cancel at the period end

- **WHEN** a Paddle subscription is canceled through `billing.cancel`
- **THEN** Paddle lists it as active with a cancel scheduled for the period end

#### Scenario: Paddle cancel of an unpaid or paused subscription

- **WHEN** a `past_due` or a `paused` subscription is cancelled
- **THEN** Paddle is told to cancel it immediately, so it is `canceled` and no payment is tried again

#### Scenario: Paddle plan change

- **WHEN** a monthly subscription is changed to the yearly price
- **THEN** Paddle gets the yearly price as the only item, with `prorated_immediately` and
  `prevent_change`

#### Scenario: Paddle plan change with a declined card

- **WHEN** Paddle cannot collect the payment for a plan change
- **THEN** the answer is `refused` with `payment_failed`, and the subscription keeps its price

#### Scenario: Paddle plan change close to the renewal

- **WHEN** Paddle refuses a change because the next billing date is within 30 minutes
- **THEN** the answer is `refused` with `not_possible_now`

### Requirement: Paddle says what a change costs

`billing.previewChange` SHALL ask Paddle's preview with the same body as the change. What is charged
now SHALL be `grand_total` and its tax `grand_total_tax`, since `total` and `tax` are before earlier
credit, and negative for a smaller plan. When a part of the cost is missing or is not an amount, the
answer SHALL be `unavailable`. A subscription in a trial SHALL be refused, as for the change.

#### Scenario: Paddle preview of a change

- **WHEN** a buyer in a country with tax and with earlier credit asks about the yearly price
- **THEN** the answer has what is charged after the credit, the tax in that amount, the credit used,
  the next renewal and its price, and Paddle got the body the change sends

#### Scenario: Paddle preview of a smaller plan

- **WHEN** a buyer in a country with tax asks about a smaller plan
- **THEN** nothing is charged now, the tax is 0, and the answer has the new credit

#### Scenario: Paddle preview without a cost

- **WHEN** Paddle's answer is empty, has a negative amount to pay, or lacks an amount, the currency
  or a readable next billing date
- **THEN** the answer is `unavailable`

#### Scenario: Paddle preview in a trial

- **WHEN** the cost of a change is asked during a trial
- **THEN** the answer is `refused` with `not_possible_now`, and Paddle's preview is not asked

### Requirement: Links into Paddle's customer portal

`managementLink` SHALL create a new portal session for the customer and the subscription, and
answer its payment-method link when `fixPayment` is true, else its link to the subscription.

#### Scenario: Paddle payment-method link

- **WHEN** a link is asked for with `fixPayment` true
- **THEN** a portal session is created, and the answer is its payment-method update link

### Requirement: The catalog comes from Paddle's prices

`catalog.listProducts` SHALL list Paddle's recurring prices, active and archived, over every page:
the price id as `externalProductId`, and the price's custom data `store_identifier` as
`storeIdentifier`. A price without it SHALL be listed with its own price id, so catalog sync skips
it and names it in one warning.

#### Scenario: Paddle prices listed

- **WHEN** Paddle has an active price with `store_identifier` `pro_yearly`, an archived price with
  the same identifier, and a price without one
- **THEN** the first two are listed with `pro_yearly`, and the third with its price id

#### Scenario: Paddle price details listed

- **WHEN** Paddle has an active monthly price of 900 `USD` and an archived one
- **THEN** each is listed with its amount, currency, interval and status

### Requirement: Price and product events are catalog changes

`webhook.catalogChanged` SHALL answer true for `price.created`, `price.updated` and
`product.updated`, and false for every other event.

#### Scenario: Paddle price and product changes

- **WHEN** `price.created`, `price.updated`, `product.updated` and `subscription.updated` events
  are asked about
- **THEN** only the first three change the catalog

### Requirement: A subscription carries what its subscriber is charged

For each subscription that is not canceled, `readState` SHALL read its
`recurring_transaction_details` and report their total and currency as the purchase's price: it
counts the buyer's country price, discount and tax, which the catalog price does not. When that
read fails, `readState` SHALL report that subscription without a price and answer as it otherwise
would.

#### Scenario: Paddle subscriber's own price

- **WHEN** Paddle's recurring charge of a subscription is 1080 `EUR`, and its catalog price is 900
  `USD`
- **THEN** the purchase's price is 1080 `EUR`

#### Scenario: Paddle charge that cannot be read

- **WHEN** Paddle answers an outage for a subscription's recurring charge
- **THEN** `readState` answers `ok`, and the subscription's purchase has no price
