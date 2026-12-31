# revenuecat-adapter Specification

## Purpose

The RevenueCat adapter: its client, how it maps subscriptions, one-time purchases, end reasons and grace, its webhook and its catalog.

## Requirements

### Requirement: A typed client for RevenueCat's REST API

`packages/revenuecat` SHALL hold a client for RevenueCat's REST API version 2, calling through
`openapi-fetch`, with hand-written types for only the lists and fields it reads. It SHALL NOT hold
a copy of RevenueCat's OpenAPI file, which has no licence to share it. The adapter
`revenueCat({ account, projectId, apiKey, webhookAuth })` SHALL use that client only. The key
needs read access to customer information and to products. A timeout, a network failure, a
`5xx` or a `429` SHALL answer `{ status: 'unavailable' }`. A `404` with type
`resource_missing` for a customer SHALL answer `{ status: 'unknown_customer' }`. Lists SHALL be read page
by page until `next_page` is null. A read SHALL stop and answer `{ status: 'unavailable' }` when a
`next_page` repeats a cursor it has already read, or after 100 pages, and log an error that
names the customer or the project, the path and the pages read.

#### Scenario: Two pages of subscriptions

- **WHEN** RevenueCat answers a customer's subscriptions in two pages
- **THEN** `readState` answers the items of both pages

#### Scenario: RevenueCat unavailable

- **WHEN** RevenueCat answers `429` to a read
- **THEN** `readState` answers `{ status: 'unavailable' }`

#### Scenario: Customer unknown to RevenueCat

- **WHEN** RevenueCat answers `404` with type `resource_missing` for a customer
- **THEN** `readState` answers `{ status: 'unknown_customer' }`

#### Scenario: Next page that repeats its cursor

- **WHEN** RevenueCat answers a page whose `next_page` repeats a cursor already read
- **THEN** `readState` answers `{ status: 'unavailable' }`

#### Scenario: Read stopped after 100 pages

- **WHEN** RevenueCat answers 100 pages of a customer's subscriptions, each with a new
  `next_page`
- **THEN** `readState` answers `{ status: 'unavailable' }` and logs an error that names the
  customer, the path and the 100 pages read

### Requirement: Subscriptions are read, mapped and written as neutral purchases

`readState(customer)` SHALL read `GET /projects/{project_id}/customers/{customer_id}/subscriptions`
and map each item:

- `external_id` is RevenueCat's own subscription `id`, which stays the same across renewals;
- `external_product_id` is RevenueCat's `product_id` (`prod…`), not the store's;
- `channel` is the item's `store`: `app_store`, `play_store` or `test_store`. Items of any
  other store SHALL be left out;
- `environment` is the item's `environment` (`production` or `sandbox`);
- `kind` is `subscription`; `period_start` is `current_period_starts_at`, else `starts_at`;
  `period_end` is the later of `current_period_ends_at` and `ends_at`;
- `will_renew` is false when `auto_renewal_status` is `will_not_renew` or `will_pause`, else
  true (so `has_already_renewed` stays renewing);
- `trial_ends_at` is `period_end` while the item's `status` is `trialing`, else null;
- the purchase reports a billing issue while the item's `status` is `in_billing_retry` or
  `in_grace_period`;
- with `gives_access` true, `access_ends_at` is `period_end`; with `gives_access` false,
  `access_ends_at` and `ended_at` are the earlier of `period_end` and the read time.

RevenueCat's access flag decides whether there is access; its dates decide how long.

#### Scenario: Purchase gives a store subscription

- **WHEN** RevenueCat lists one App Store subscription with access that will renew
- **THEN** `readState` answers one `app_store` neutral purchase with RevenueCat's `id`, its
  `prod…` id, `will_renew` true and `access_ends_at` equal to the period end

#### Scenario: Renewal keeps the subscription id

- **WHEN** RevenueCat lists the same subscription `id` with a later `current_period_ends_at`
- **THEN** `readState` answers the same `external_id` with the later `period_end`

#### Scenario: Subscription without access ends

- **WHEN** RevenueCat lists a subscription with `gives_access` false, `auto_renewal_status`
  `will_not_renew` and a period end in the past
- **THEN** `readState` answers it with `ended_at` and `access_ends_at` equal to that period end,
  and `end_reason` `cancelled`

#### Scenario: Other stores left out

- **WHEN** RevenueCat lists a `stripe` subscription and a `play_store` one
- **THEN** `readState` answers only the `play_store` one

#### Scenario: Trial on a yearly plan

- **WHEN** RevenueCat lists a subscription with `status` `trialing`
- **THEN** `readState` answers it with `trial_ends_at` equal to its `period_end`

### Requirement: An ended subscription says why it ended

A subscription with `gives_access` false SHALL get its `end_reason` from the first of these that
applies:

1. The webhook event that caused the read, when it names this subscription (its
   `transaction_id` or `original_transaction_id` equals the item's
   `store_subscription_identifier`): the `expiration_reason` of an `EXPIRATION` event or the
   `cancel_reason` of a `CANCELLATION` event, `UNSUBSCRIBE` as `cancelled`, `BILLING_ERROR` as
   `billing_error` and `CUSTOMER_SUPPORT` (RevenueCat's reason for a refund) as `refund`. Its
   other values (`DEVELOPER_INITIATED`, `PRICE_INCREASE`, `UNKNOWN`, `SUBSCRIPTION_PAUSED`) name
   no reason here, so the rules below apply.
2. The item's `status` `in_billing_retry`: `billing_error`.
3. The item's `auto_renewal_status`: `will_change_product` as `plan_changed`;
   `will_not_renew` or `requires_price_increase_consent` as `cancelled`.
4. Otherwise `expired`.

The field names and values are RevenueCat's (its API reference for the subscription, its webhook
documentation for the event). RevenueCat reports no chargeback, so the core has no such
reason. Which store id an event carries for a subscription is assumed, to check on the first real
event (design D9).

#### Scenario: Ended with no known reason

- **WHEN** RevenueCat lists a subscription with `gives_access` false, `status` `expired` and
  `auto_renewal_status` `will_renew`
- **THEN** `readState` answers it with `end_reason` `expired`

#### Scenario: Ended in billing retry

- **WHEN** RevenueCat lists a subscription with `gives_access` false and `status`
  `in_billing_retry`
- **THEN** `readState` answers it with `end_reason` `billing_error`

#### Scenario: Ended for a product change

- **WHEN** RevenueCat lists a subscription with `gives_access` false and `auto_renewal_status`
  `will_change_product`
- **THEN** `readState` answers it with `end_reason` `plan_changed`

#### Scenario: End reason from the expiration event

- **WHEN** an `EXPIRATION` event with `expiration_reason` `BILLING_ERROR` names a subscription
  that RevenueCat lists with `gives_access` false, `status` `expired` and `auto_renewal_status`
  `will_renew`
- **THEN** `readState`, given that event, answers it with `end_reason` `billing_error`

#### Scenario: Refund named by the cancellation event

- **WHEN** a `CANCELLATION` event with `cancel_reason` `CUSTOMER_SUPPORT` names a subscription
  that RevenueCat lists with `gives_access` false
- **THEN** `readState`, given that event, answers it with `end_reason` `refund`

#### Scenario: Event of another subscription leaves the reason alone

- **WHEN** a `CANCELLATION` event with `cancel_reason` `CUSTOMER_SUPPORT` names another store
  transaction than the subscription RevenueCat lists with `gives_access` false and
  `auto_renewal_status` `will_not_renew`
- **THEN** `readState`, given that event, answers it with `end_reason` `cancelled`

### Requirement: Store grace comes from the webhook's expiry field

The adapter SHALL read store grace from the webhook. When the read was caused by a webhook event that carries an expiry time for a subscription
that RevenueCat lists with access, and that time is later than the period end, the adapter SHALL
use it as `access_ends_at`. Otherwise there SHALL be no access during the store's grace period:
`access_ends_at` stays the period end.

#### Scenario: Grace from the webhook's expiry

- **WHEN** an event for a subscription in billing retry carries an expiry 3 days after the
  period end, and RevenueCat lists the subscription with access
- **THEN** `readState` answers `access_ends_at` equal to the event's expiry

#### Scenario: No grace without the webhook's expiry

- **WHEN** a sync, with no event, reads a subscription in billing retry that RevenueCat lists
  with access and a period end in the past
- **THEN** `readState` answers `access_ends_at` equal to that period end

### Requirement: One-time purchases are read too

`readState` SHALL also read `GET /projects/{project_id}/customers/{customer_id}/purchases`. Each
item SHALL map to a neutral purchase of kind `one_time` with RevenueCat's `id` as `external_id`
and its `product_id`. An `owned` purchase SHALL have `access_ends_at` null (lifetime). A
`refunded` purchase SHALL have `ended_at` and `access_ends_at` set to the read time and
`end_reason` `refund`.

#### Scenario: Lifetime purchase

- **WHEN** RevenueCat lists one `owned` purchase
- **THEN** `readState` answers a `one_time` neutral purchase with `access_ends_at` null

#### Scenario: Refunded one-time purchase

- **WHEN** RevenueCat lists one `refunded` purchase
- **THEN** `readState` answers it with `ended_at` set and `end_reason` `refund`

### Requirement: The webhook names customers, including transfers and aliases

The adapter SHALL implement `describeManagement(product)`: the reason "Prices and products are
managed in App Store Connect and Google Play" and a link to the product in RevenueCat's
dashboard. `webhook.verify` SHALL compare the `Authorization` header with `webhookAuth` in constant time.
`webhook.customersIn(event)` SHALL collect `transferred_to`, `transferred_from`,
`app_user_id`, `original_app_user_id` and `aliases`, in that order, each value once. So a
restore that moves a purchase to another app user reads both customers.

#### Scenario: Right secret accepted

- **WHEN** a webhook carries the configured `Authorization` value
- **THEN** `verify` accepts it

#### Scenario: Wrong secret rejected

- **WHEN** a webhook carries another `Authorization` value, or none
- **THEN** `verify` rejects it

#### Scenario: Transfer names both customers

- **WHEN** a `TRANSFER` event has `transferred_from` `["a"]` and `transferred_to` `["b"]`
- **THEN** `customersIn` answers `b` and `a`, once each

#### Scenario: Aliases named once

- **WHEN** an event has `app_user_id` `a` and `aliases` `["a", "c"]`
- **THEN** `customersIn` answers `a` and `c`

### Requirement: The catalog comes from RevenueCat's product list

`catalog.listProducts()` SHALL read `GET /projects/{project_id}/products`, every page, and answer
each product's `id` (`prod…`) and `store_identifier`, archived products too. A list it cannot
read whole SHALL reject, never answer part of the catalog. The rejection's message SHALL name
the HTTP status of the failed answer, or `timeout`, so a key without
`project_configuration:products:read` (a `403`) is visible in `sweep()`'s log. The adapter SHALL NOT implement
`catalogAdmin`, `pricing` or `billing`: the stores own prices, and the phone buys and cancels.

#### Scenario: Products listed with store identifiers

- **WHEN** RevenueCat lists `prod3624ad9bf9` with `store_identifier` `pro_yearly`
- **THEN** `listProducts` answers that pair

#### Scenario: Catalog unavailable

- **WHEN** RevenueCat answers `429` to the products read
- **THEN** `listProducts` rejects with an error that names `HTTP 429`

#### Scenario: RevenueCat is a mirror provider

- **WHEN** the adapter is registered
- **THEN** its capabilities are `listProducts` only, and `describeManagement` answers the
  reason and a dashboard link
