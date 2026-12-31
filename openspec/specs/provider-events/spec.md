# provider-events Specification

## Purpose

The webhook route that saves each provider event, and the durable queue that processes it.
## Requirements
### Requirement: One webhook route per provider saves the event

The plugin SHALL mount one webhook route per registered provider. The route SHALL call the
provider's `webhook.verify(request)` and answer `401` when it fails, and `400` when the body is
not an event with an id (`webhook.eventId(event)`). Otherwise it SHALL save the body, parsed as
JSON, in `provider_event` with status `pending`, `attempts` 0, `next_attempt_at` and `received_at` set to now, and answer `200`. It
SHALL NOT read the provider's API or write `purchase` rows. An event whose
(`provider`, `external_event_id`) is already saved SHALL be answered `200` and saved once.

#### Scenario: Valid event saved

- **WHEN** a provider posts a valid event to its webhook route
- **THEN** the answer is `200`, one `pending` `provider_event` row holds the parsed body, and no
  `purchase` row has changed

#### Scenario: Wrong secret refused

- **WHEN** a request to a webhook route fails the provider's `verify`
- **THEN** the answer is `401` and nothing is saved

#### Scenario: Duplicate webhook saved once

- **WHEN** a provider posts the same event id twice
- **THEN** both answers are `200` and one `provider_event` row exists

#### Scenario: Webhook with a NUL character saved

- **WHEN** a provider posts an event whose body has a string with an escaped NUL character
  (`\u0000`)
- **THEN** the answer is `200` and the saved body has the string without the NUL character, on
  both databases

### Requirement: Events are processed from a durable queue

Processing SHALL take due events (`pending`, `next_attempt_at` not later than now) by a lease:
one `UPDATE … RETURNING` that pushes `next_attempt_at` forward and adds 1 to `attempts`, whose
`WHERE` repeats the due condition. It SHALL NOT use `FOR UPDATE` or `SKIP LOCKED`. An event
whose lease ran out (the process died) SHALL be due again.

For a leased event, processing SHALL call `webhook.customersIn(event)`, find the user of each named
customer, read each such customer with `readState`, given that event (each event is read on its
own, even when another event of the run names the same customer), and pass the result to the writer with the
event's id as the cause. A customer's user SHALL be the one `billing_customer` links it to, else
the user whose `id` equals the customer id. A customer with no user SHALL be skipped. On success the event SHALL
be set `processed` with `processed_at`; an event that names no customer SHALL be set
`ignored`, and one whose named customers all have no user SHALL be set `unknown_user`. The
lease SHALL push `next_attempt_at` 5 minutes forward. When processing throws, the event SHALL
stay `pending` with `next_attempt_at` set to now plus `2^attempts` minutes; after the 6th
attempt it SHALL be set `failed`. Each failed attempt SHALL store its error message in
`last_error`, so the latest one stays with the event. An event whose provider is no longer
registered SHALL be set `failed` at once, with a `last_error` that names the provider, and not
tried again. One event that fails SHALL NOT stop the run from processing the others. Events
received more than 90 days ago SHALL be deleted.

#### Scenario: Two workers take each event once

- **WHEN** two processing runs start at the same moment over the same due events
- **THEN** each event is leased by exactly one run, and its `attempts` is 1

#### Scenario: Out-of-order webhook changes nothing

- **WHEN** a newer event for a customer has been processed, and an older event for the same
  customer is processed after it
- **THEN** the customer's rows are unchanged and no history line is written

#### Scenario: Event for an unknown user

- **WHEN** an event is processed whose named customers match no link and no user's id
- **THEN** the event is `unknown_user`, no provider is read, and it is not taken again

#### Scenario: Failing event tried again later

- **WHEN** processing an event throws
- **THEN** the event is `pending` with `attempts` 1 and `next_attempt_at` 2 minutes later, and
  a run before that time does not take it

#### Scenario: Event failed after the last attempt

- **WHEN** processing an event throws on its 6th attempt
- **THEN** the event is `failed` and is not taken again

#### Scenario: Failed attempt keeps its error

- **WHEN** processing an event throws "RevenueCat is down", and on the next attempt throws
  "Still down"
- **THEN** the event is `pending` with `last_error` "Still down" in its message

#### Scenario: Event of an unregistered provider failed at once

- **WHEN** a due event names a provider that is not registered (it was removed from the
  plugin's options after the event was saved)
- **THEN** after one run the event is `failed` with `attempts` 1 and a `last_error` that names
  the provider, and the next run does not take it

#### Scenario: One failing event does not stop the others

- **WHEN** one run takes three due events, and the read for the second one throws
- **THEN** the first and the third are `processed`, and the second is `pending` with its error

#### Scenario: Each event is read with its own payload

- **WHEN** two due events name the same customer and one run processes them
- **THEN** the customer is read once for each event, each read given its own event

#### Scenario: Old events pruned

- **WHEN** processing runs and one event was received 91 days ago and another 89 days ago
- **THEN** only the 89-day-old event remains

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
