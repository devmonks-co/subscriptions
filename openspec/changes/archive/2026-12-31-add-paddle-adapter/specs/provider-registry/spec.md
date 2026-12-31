## MODIFIED Requirements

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
