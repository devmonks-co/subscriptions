# product-catalog Specification

## Purpose

Mapping each provider's product ids to the declared products, and web prices set through the provider.

## Requirements

### Requirement: Catalog sync fills `provider_product` from the provider's list

For each provider with `catalog`, catalog sync SHALL call `listProducts()` and, for each listed
product whose store identifier is one that a declared product lists in `storeIdentifiers` (for
example `pro_yearly`, or `pro_yearly:annual` for Google Play), create or update the
`provider_product` row (`provider`, `account`, `external_product_id`) with that product's id:
one row per listed product id, so several listed products (an App Store and a Test Store
product with one store identifier) map to one declared product.
So a provider's own product ids are never copied by hand. The plugin SHALL refuse to start when
two declared products list the same store identifier. Catalog sync SHALL write only mappings
that are new or point to another product, and SHALL call `onAccessChange` for the users whose
access those mappings change. A listed product with no match SHALL be skipped with one warning
per product while the process runs (a provider also lists its archived products, so a warning on
every run would be noise). When `listProducts()` fails, catalog sync SHALL log it, count it as a
failure of the run, and leave that provider's rows alone; the rest of the run goes on. Catalog
sync SHALL NOT change `price_cents` or `currency`, and SHALL NOT delete rows. A provider without
`catalog` SHALL be left alone; its rows are edited in admin. Catalog sync SHALL run in `sweep()`
for every provider, and once for the read's provider when a read lists a provider product id
that has no `provider_product` row, before the read's purchases are written. A read SHALL start
that catalog sync at most once per provider account in 10 minutes: a read within that time, or
while the sync runs, shares the last one, so a user who owns a product no declaration matches
cannot make the core list the provider's products on every read.

#### Scenario: Catalog sync maps prod ids

- **WHEN** a provider lists `prod3624ad9bf9` (App Store) and `prodtest0001` (Test Store), both
  with store identifier `pro_yearly`, and the declared product `pro_yearly` lists that identifier
- **THEN** one `provider_product` row per `prod…` id maps (`provider`, `account`, that id) to
  `pro_yearly`

#### Scenario: Listed product with no match skipped

- **WHEN** a provider lists a product that no declaration matches, and catalog sync runs twice
- **THEN** no `provider_product` row is written for it, and one warning names it

#### Scenario: Unknown product id runs catalog sync

- **WHEN** a read meets a `prod…` id with no `provider_product` row, and the provider now lists
  it with a declared store identifier
- **THEN** catalog sync runs once, the mapping is stored, and the row gives access through it

#### Scenario: Unknown product id does not sync the catalog again within the interval

- **WHEN** a user owns a product that no declaration matches, and reads of that user run twice at
  once and then once more within 10 minutes
- **THEN** the provider's `listProducts()` is called once

#### Scenario: Provider without a catalog left alone

- **WHEN** catalog sync runs and a provider has no `catalog` group
- **THEN** its `provider_product` rows are unchanged

#### Scenario: Catalog sync calls the hook

- **WHEN** a user's live row was stored before its provider product id was mapped, and catalog
  sync maps that id to `pro_yearly`
- **THEN** `onAccessChange` is called once for the user, with `pro`

#### Scenario: Unreadable catalog leaves mappings alone

- **WHEN** a provider's `listProducts()` fails and `sweep()` runs
- **THEN** the run counts one failure, and the `provider_product` rows are unchanged

#### Scenario: Store identifier declared twice refused

- **WHEN** two declared products list the store identifier `pro_yearly`
- **THEN** the plugin refuses to start, naming the identifier

### Requirement: Web prices live in `provider_product`

`price_cents` and `currency` SHALL be set only for a provider with `pricing`, through the
core's `setPrice` action, which calls the provider's `pricing.setPrice` first and stores the
price after it succeeds. Store prices SHALL never be stored: for a provider without `pricing`
both stay null.

#### Scenario: Price set for a provider that owns prices

- **WHEN** an admin sets 4599 `USD` on a `provider_product` row of a provider with `pricing`
- **THEN** the provider's `setPrice` is called once, and the row holds 4599 and `USD`
