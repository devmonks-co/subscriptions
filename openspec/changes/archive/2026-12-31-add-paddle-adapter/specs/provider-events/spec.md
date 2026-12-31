## ADDED Requirements

### Requirement: A change of the provider's catalog reaches the project at once

The webhook route SHALL call the plugin option `hooks.onCatalogChange` with
`{ provider, account, event }` for an event that changes the catalog, after it checked the request and
saved the event, and before it answers. A provider MAY say which events those are
(`webhook.catalogChanged`). A hook that
throws SHALL be logged, and the answer SHALL still be `200`. `sweep()` SHALL call the hook again
when it processes the event, and set the event `processed`; a hook that throws there is retried as
any failing event is. So the hook may be called more than once for one change. So that a slow hook
holds up nothing else, `sweep()` SHALL process catalog events after its other events and its due
reads, and SHALL count a call that has not answered within 30 seconds as one that threw.

#### Scenario: Catalog change told at once

- **WHEN** a provider posts a signed event that changes its catalog
- **THEN** the hook is called with the provider, account and event before the answer, which is `200`

#### Scenario: Unsigned catalog change not told

- **WHEN** the same event fails the provider's `verify`
- **THEN** the answer is `401` and the hook is not called

#### Scenario: Failing catalog hook keeps the event

- **WHEN** the hook throws in the webhook route, and `sweep()` runs after the hook works again
- **THEN** the route answers `200`, `sweep()` calls the hook, and the event is `processed`

#### Scenario: Hanging catalog hook holds up no purchase event

- **WHEN** the hook never answers, and `sweep()` takes a catalog event and a later purchase event
- **THEN** the purchase event is `processed` while the hook still runs, and after 30 seconds
  `sweep()` answers and leaves the catalog event `pending` to be tried again
