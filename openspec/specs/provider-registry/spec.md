# provider-registry Specification

## Purpose

The provider interface, the checks at plugin start, and the capabilities derived from it.
## Requirements
### Requirement: Every provider implements two required groups

A provider SHALL be an object with an `id`, an `account` (taken from the adapter's options),
and two required groups:

- `webhook`: `verify(request)` checks that a webhook comes from the provider,
  `eventId(event)` gives the event's id (undefined when the body is not an event), and
  `customersIn(event)` names the customers the event is about;
- `readState(customer, event?)`: answers what is true now for that customer:
  `{ status: 'ok', purchases }`, `{ status: 'unknown_customer' }` or
  `{ status: 'unavailable' }`. `event` is the webhook that caused the read, if any.

No adapter SHALL apply a webhook event's contents. The event names the customer, and the core
reads that customer's current state; the adapter MAY read details of the event for that read
(a grace expiry, an end reason), never whether there is access. `subscriptions({ providers })` SHALL refuse to start
when a provider lacks a required group, or when two providers share an `id`: the webhook route
and `provider_event` name a provider by its `id` alone, so a project with two accounts of one
provider gives them distinct ids. It SHALL also refuse a provider whose `id` is `admin`: that
id is reserved for admin grants.

#### Scenario: Provider without a required group refused

- **WHEN** the plugin is created with a provider that has no `readState`
- **THEN** creating it throws an error that names the provider and the missing group

#### Scenario: Duplicate provider id refused

- **WHEN** the plugin is created with two providers that share an `id` and have different
  accounts
- **THEN** creating it throws an error that names the shared id

#### Scenario: Reserved provider id refused

- **WHEN** the plugin is created with a provider whose `id` is `admin`
- **THEN** creating it throws an error that says the id is reserved for grants

### Requirement: Optional groups, and capabilities derived from them

A provider MAY implement any of four optional groups, and the core SHALL accept only what it
really implements:

- `catalog`: `listProducts()` reads its products;
- `catalogAdmin`: `createProduct`, `updateProduct`, `archiveProduct`;
- `pricing`: `setPrice(productId, amount, currency)`, where we own the price;
- `billing`: `checkout`, `cancel`, `changeProduct`, where our API starts and stops payments.

The arguments and results of `billing` SHALL be the same for every provider:

- `checkout({ user, customer, externalProductId })`: `user` is the user's id, email and whether
  the email is verified; `customer` is the user's linked customer, if any. It answers the
  provider's customer, its environment and the URL where the user pays;
- `cancel({ customer, externalId })`: stops the renewal; access stays until the period end;
- `changeProduct({ customer, externalId, externalProductId })`: moves the purchase to another
  of the provider's products.

`billing` MAY also have `previewChange({ customer, externalId, externalProductId })`, for a provider
that can say what `changeProduct` would cost now. It SHALL change nothing, and it adds no capability.

Each SHALL answer `ok`, `refused` with a neutral reason, or `unavailable`. `cancel` and
`changeProduct` SHALL answer no purchase state: the core reads the customer again.

A provider MAY also have `managementLink({ customer, externalId, fixPayment })`, which answers
in the same way with a new link to the page where the user manages the purchase or updates the
payment. It is not a group and adds no capability.

The core SHALL derive each provider's capabilities from the groups it implements, and from
nothing else. No core code and no answer SHALL depend on a provider's name. A provider with
`billing` is a drive provider; one without is a mirror provider.

#### Scenario: Capabilities of a mirror provider

- **WHEN** a provider implements `webhook`, `readState` and `catalog` only
- **THEN** its capabilities are `listProducts` only, and it is a mirror provider

#### Scenario: Capabilities of a drive provider

- **WHEN** a provider implements all six groups
- **THEN** its capabilities include `listProducts`, `createProduct`, `updateProduct`,
  `archiveProduct`, `setPrice`, `checkout`, `cancel` and `changeProduct`, and it is a drive
  provider
