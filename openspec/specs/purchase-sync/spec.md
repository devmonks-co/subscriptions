# purchase-sync Specification

## Purpose

The sync route, `sweep()`, the read schedule, and the rule for rows a provider stops listing.
## Requirements
### Requirement: The sync route reads the signed-in user now

The plugin SHALL expose a sync route for the signed-in user. It SHALL read, with `readState`,
every customer linked to the user in `billing_customer`, and for each provider with no link,
the customer whose id is the user's id. It SHALL pass each result to the writer with the cause
reason `sync`, so its history lines say which read wrote them, then answer the user's entitlements and purchase rows (each with `can`). The app calls
it after a purchase and after a restore, so access does not wait for the webhook. The route SHALL be `POST /subscriptions/sync` under Better Auth's base path, at most 10 calls a
minute per user (`429` beyond). A signed-out request SHALL be answered `401`. When a provider
is unavailable the route SHALL write nothing
for it and answer `503`.

#### Scenario: Sync right after a purchase

- **WHEN** the provider's state for a signed-in user has a new subscription that gives `pro`,
  and the user calls the sync route
- **THEN** the answer lists `pro` and the new purchase row, its `started` line has the reason
  `sync`, and no webhook was needed

#### Scenario: Sync while signed out

- **WHEN** a request without a session calls the sync route
- **THEN** the answer is `401` and no provider is read

#### Scenario: Too many syncs

- **WHEN** a signed-in user calls the sync route an 11th time within one minute
- **THEN** the answer is `429` and no provider is read

#### Scenario: Provider unavailable on sync

- **WHEN** the provider answers unavailable to a signed-in user's sync
- **THEN** the answer is `503` and the user's rows are unchanged

### Requirement: `sweep()` catches what webhooks missed

The plugin SHALL expose `sweep()` as the server-only endpoint `auth.api.sweep()`, which the
project's scheduler calls. One run SHALL, in order: delete events past 90 days; lease and
process the due provider events (every run); run catalog sync; read, with the cause reason
`sweep`, the customers of the rows that are due; and report access ended by time.

The schedule is one optional plugin option, `readSchedule`, each field optional: `leadMinutes`
(default 60), `minGapMinutes` (default 60), `maxGapMinutes` (default 1440), `windowDays`
(default 30) and `missingGapMinutes` (default 60, below). The plugin SHALL refuse to start when
a field is negative or not a finite number, or when `minGapMinutes` is above `maxGapMinutes`.

A row that is not ended has up to three marks: its `access_ends_at` minus the lead
(`leadMinutes`), its `access_ends_at`, and its `missing_since` plus the missing gap. The lead
mark SHALL make the row due once: when it has passed and `checked_at` is null or earlier than
it, whatever the length of the lead. The other two marks repeat, from the later of them that has
passed: the row SHALL be due right away when `checked_at` is null or earlier than that mark, then
whenever the time since `checked_at` is at least the time from the mark to `checked_at`, but at
least `minGapMinutes` and at most `maxGapMinutes` (so, by default, about 1, 2, 4 hours after the
mark and so on, capped at daily). So:

- a row is read once inside the lead before its end;
- after its end it is read again and again while it stays unrenewed, until `windowDays` days
  after the end. A renewal moves `access_ends_at`, which starts the schedule again;
- a missing row is read after its gap on the same growing schedule, with no `windowDays` limit,
  so it keeps being read, at most every `maxGapMinutes`. It ends at the first `ok` read that
  still does not list it. While its reads fail or answer `unknown_customer`, it keeps its access
  until its `access_ends_at`.

Only `sweep()` SHALL set `checked_at`: every read attempt of `sweep()`, whatever it answers
(`ok`, `unknown_customer`, unavailable or an error), SHALL set it on the customer's due rows, so a
customer the provider does not know or cannot read now follows the same growing gap and is not
read on every sweep. `checked_at` so means the last time `sweep()` tried to read the row.
`sweep()` SHALL NOT read a customer that a due event already had read in this run with an `ok`
or `unknown_customer` answer, and SHALL set `checked_at` on that customer's due rows, since that
read counts as their check (a customer whose event read was unavailable or threw is read again
and counted as a failure if it fails again). A sync read SHALL NOT set it. It SHALL NOT read a
customer with no due row, so its cost does not grow with the number of paying users.

Access ended by time: `sweep()` SHALL call `onAccessChange` for each user with a row whose
`access_ends_at` passed after `windowDays` days ago and is later than its
`access_change_notified_at` (or that has none), when the user's entitlement set changed. The
rows SHALL be marked (`access_change_notified_at` set to now) before the hook is called, so two
runs never report one row twice and a report is delivered at most once: like an error from the
hook, a run that stops between the mark and the hook is logged, not retried. A passed row whose
`access_ends_at` is more than `windowDays` days ago SHALL be marked without calling the hook, so
a database adopted with old rows does not report them. A write that itself ends a row's access
(the writer, a removed grant, a row ended by missed reads) calls the hook through the writer, so
when the row gave access until that write, it SHALL set `access_change_notified_at` to the
write's time, and `sweep()` SHALL NOT report that row again. A write that ends a row whose access
had already passed SHALL leave `access_change_notified_at` as it is, so `sweep()` reports it.

One customer's failure SHALL NOT stop the others, and a catalog that cannot be read SHALL NOT
stop the run (spec `product-catalog`). It SHALL answer how many events it processed, how many
customers it read, and how many reads failed, customer reads and catalog reads together.

#### Scenario: Sweep reads a due row

- **WHEN** a row's `access_ends_at` is within the lead, no read has checked it, its provider
  now says it has ended, and `sweep()` runs
- **THEN** the row has `ended_at` set, its `expired` line has the reason `sweep`, and the run
  counts one customer read

#### Scenario: Sweep leaves rows far from their end alone

- **WHEN** every row ends after the lead and `sweep()` runs
- **THEN** no provider is read

#### Scenario: Sweep does not read a checked row again

- **WHEN** a row's `access_ends_at` is within the lead, no read has checked it, the provider
  still lists it unchanged, and `sweep()` runs twice within the lead
- **THEN** the customer is read once

#### Scenario: Late renewal is read again

- **WHEN** a row was read an hour after its end and was not renewed, two hours have passed
  since that read, the provider now lists it renewed, and `sweep()` runs
- **THEN** the customer is read, and the row's `access_ends_at` is the renewed end

#### Scenario: Row checked after its end is not read again within the gap

- **WHEN** one row was last checked 2 hours after its end and 1 hour ago, another was last
  checked half an hour after its end and 2.5 hours ago, neither is renewed, and `sweep()` runs
- **THEN** only the second row's customer is read

#### Scenario: Unknown customer is not read on every sweep

- **WHEN** a row's end passed an hour ago, the provider answers that it does not know the
  customer, and `sweep()` runs twice
- **THEN** the customer is read once

#### Scenario: Missing row is read again after the window

- **WHEN** a yearly row with access far in the future went missing 40 days ago (more than
  `windowDays`), no read has checked it since, the provider still does not list it, and
  `sweep()` runs
- **THEN** the customer is read, and the row has `ended_at` set and gives no access

#### Scenario: Lead setting used

- **WHEN** `leadMinutes` is 180, a row ends in 2 hours, no read has checked it, and `sweep()` runs
- **THEN** the customer is read

#### Scenario: Long lead checks once

- **WHEN** `leadMinutes` is 300, a row ends in 2 hours, a sweep checked it 2 hours ago (inside
  the lead), and `sweep()` runs
- **THEN** no provider is read

#### Scenario: Minimum gap setting used

- **WHEN** `minGapMinutes` is 30, a row ended an hour ago and was checked 35 minutes ago, and
  `sweep()` runs
- **THEN** the customer is read

#### Scenario: Maximum gap setting used

- **WHEN** `maxGapMinutes` is 120, a row ended 10 days ago and was checked 3 hours ago, and
  `sweep()` runs
- **THEN** the customer is read

#### Scenario: Window setting used

- **WHEN** `windowDays` is 7, a row ended 10 days ago and was never checked or reported, and
  `sweep()` runs
- **THEN** no provider is read and `onAccessChange` is not called

#### Scenario: Read schedule settings refused when invalid

- **WHEN** the plugin starts with `leadMinutes` -1, or with `minGapMinutes` 120 and
  `maxGapMinutes` 60
- **THEN** it refuses to start, naming the setting

#### Scenario: Sweep processes due events

- **WHEN** two events are due for one customer that also has a due row, and `sweep()` runs
- **THEN** both events are `processed`, the run counts two events, the customer is read once for
  each event and not again for its due row, and the due row has `checked_at` set

#### Scenario: Sweep reports access ended by time

- **WHEN** a user's only row for `pro` passed its `access_ends_at` an hour ago with no new
  write, and `sweep()` runs twice
- **THEN** `onAccessChange` is called once, with no entitlements

#### Scenario: Old ended rows are not reported

- **WHEN** a user's only row for `pro` passed its `access_ends_at` 31 days ago, was never
  reported, and `sweep()` runs
- **THEN** `onAccessChange` is not called, and the row has `access_change_notified_at` set

#### Scenario: Access ended by a write is not reported again

- **WHEN** a read ends a user's only row for `pro` (a refund), and `sweep()` runs
- **THEN** `onAccessChange` is called once for the loss, by the write, with no entitlements

#### Scenario: One failing customer does not stop the sweep

- **WHEN** two customers are due for a read, and reading the first throws
- **THEN** the second is still read, the run counts one failure, and both rows have `checked_at`
  set (the failed attempt moved its row's schedule too)

### Requirement: A row the provider stops listing ends after a gap

After a read of a customer, the core SHALL compare the listed purchases with the stored rows of
that customer, provider and account that are not ended:

- the read failed (the provider is unavailable): nothing changes (a `sweep()` attempt sets only
  `checked_at`, above);
- the provider does not know the customer: nothing changes (likewise), and the core SHALL log
  one warning per missing row of that customer, naming the provider, account, customer and row,
  so the project can see a row that keeps its access because its reads answer unknown;
- the provider knows the customer and does not list a stored row: when its `missing_since` is
  null, it SHALL be set to now; when `missing_since` is at least the missing gap ago
  (`readSchedule.missingGapMinutes`, default 60), the row SHALL end (`ended_at` set to now,
  `end_reason` `expired`, and `access_ends_at` set to now unless it is already earlier) with an
  `expired` history line. Any read that lists the row SHALL clear `missing_since`.

So reads closer together than the gap never end a row.

#### Scenario: Row missing for one read keeps access

- **WHEN** a customer is read once and a stored live row is not listed
- **THEN** the row is not ended, still gives access, and has `missing_since` set

#### Scenario: Row missing for the gap ends it

- **WHEN** the provider knows a customer, a read does not list a stored live row of that
  customer, and a read after the gap still does not list it
- **THEN** the row has `ended_at` set, gives no access, and has an `expired` line

#### Scenario: Two empty reads close together keep access

- **WHEN** two reads a moment apart, within the gap, do not list a stored live row
- **THEN** the row is not ended and still gives access

#### Scenario: Row listed again clears the miss

- **WHEN** a row was not listed by one read, the next read lists it, and the read after the gap
  misses it again
- **THEN** the row is not ended, and has `missing_since` set from the last read

#### Scenario: Missing gap setting used

- **WHEN** `missingGapMinutes` is 120, a row went missing 90 minutes ago, and a read still does
  not list it
- **THEN** the row is not ended

#### Scenario: Unknown customer of a missing row is logged

- **WHEN** a row of a customer went missing, and a later read answers `unknown_customer`
- **THEN** one warning names the provider, account, customer and row, and the row is not ended

#### Scenario: Failed read leaves rows alone

- **WHEN** a read of a customer fails twice in a row
- **THEN** none of the customer's rows has changed

#### Scenario: Unknown customer leaves rows alone

- **WHEN** the provider twice answers that it does not know a customer who has stored rows
- **THEN** none of the customer's rows has changed

### Requirement: Sandbox purchases give access only where accepted

The plugin SHALL take one option, `acceptSandbox` (default false). The writer SHALL store
sandbox purchases like production ones, with environment `sandbox`. They SHALL give access only
when `acceptSandbox` is true.

#### Scenario: Sandbox refused where not allowed

- **WHEN** `acceptSandbox` is false and a read lists one sandbox subscription for a product that
  gives `pro`
- **THEN** the row is stored with environment `sandbox`, and the access check for `pro`
  answers no

#### Scenario: Sandbox accepted where allowed

- **WHEN** `acceptSandbox` is true and a read lists one sandbox subscription for a product that
  gives `pro`
- **THEN** the access check for `pro` answers yes

### Requirement: The sync limit holds for a plugin built for each request

The count of a user's syncs SHALL be kept in the database (`sync_limit`), written by one statement,
so it holds across plugin instances and processes. A window starts at the user's first counted call
and lasts one minute; in it, the 11th call and every later one SHALL answer `429`.

#### Scenario: Too many syncs across builds

- **WHEN** a user calls the sync route 11 times within a minute, each time on a newly built plugin
- **THEN** the 11th answer is `429`

#### Scenario: Syncs allowed again after a minute

- **WHEN** a user was answered `429`, and calls the sync route again a minute after their first call
- **THEN** the answer is `200`
