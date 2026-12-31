# database-dialects Specification

## Purpose

The core's eight tables, and one test suite that runs on Postgres, on SQLite and on Cloudflare D1.
## Requirements
### Requirement: One test suite runs on every dialect

Every database test of the packages SHALL run once against Postgres 18, once against SQLite and
once against Cloudflare D1 (Miniflare's local D1), from the same test file. A test SHALL NOT
branch on the dialect.

#### Scenario: The suite runs on Postgres, SQLite and D1

- **WHEN** the test command runs
- **THEN** each database test is reported three times, once per dialect, and all three runs must
  pass

### Requirement: Writes stay atomic and exclusive on D1

Every store method that runs "in one transaction" on the other dialects SHALL run, on D1, which has no
interactive transaction, as one `db.batch([...])` of statements that carry their own
guards (a conditional upsert, `UPDATE … WHERE <expected state> RETURNING`, and a history line
that is inserted only when the statement before it changed a row), so that two writers on one row
write at most one of them, and the queue lease SHALL stay one `UPDATE … WHERE <due> RETURNING`,
so that no event is leased twice. No statement SHALL bind more than 100 variables, D1's limit,
however long the list it receives.

#### Scenario: Two writers on the same row

- **WHEN** two writers save a different state on the same purchase row at the same time, both
  having read the same stored row
- **THEN** exactly one save answers true, the row holds that save's values, and only that save's
  history lines are stored

#### Scenario: Two consumers leasing the queue

- **WHEN** two consumers lease the due events at the same time
- **THEN** every due event is leased by exactly one of them, and its `attempts` is 1

#### Scenario: A list longer than D1's variable limit

- **WHEN** the store marks 150 rows as checked in one call
- **THEN** all 150 rows hold the new `checked_at`

### Requirement: The core's tables work on Postgres and on SQLite

The core SHALL declare eight tables: `product`, `product_entitlement`, `provider_product`,
`purchase`, `billing_customer`, `purchase_event`, `provider_event` and `sync_limit`. Every column type SHALL
work on Postgres and on SQLite/D1: ids are text, no column is an enum (allowed values are
checked in code), JSON columns are `jsonb` on Postgres and text on SQLite, and instants are
timestamps (`timestamptz` on Postgres). The tables, keys and indexes
SHALL be exactly these, and every table SHALL also have a text `id` primary key. The indexes
beyond the keys serve the hot queries: the access rule, `sweep()`'s due rows and its claim of
access ended by time, the event lease and prune, a customer's or a user's rows, and the admin
reads (the purchase list by `created_at`, a row's history, and the log by user and by time):

| Table                 | Columns                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Keys and indexes                                                                                                                                                                                                                                                                                                                                                                                                                          |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `product`             | `key`, `kind` (`subscription`, `one_time`, `grant`), `interval` (`month`, `year`, null), `trial_days` (null), `active`                                                                                                                                                                                                                                                                                                                                      | `key` unique                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `product_entitlement` | `product_id`, `entitlement`                                                                                                                                                                                                                                                                                                                                                                                                                                 | (`product_id`, `entitlement`) unique                                                                                                                                                                                                                                                                                                                                                                                                      |
| `provider_product`    | `provider`, `account`, `external_product_id`, `product_id`, `price_cents` (null), `currency` (null)                                                                                                                                                                                                                                                                                                                                                         | (`provider`, `account`, `external_product_id`) unique                                                                                                                                                                                                                                                                                                                                                                                     |
| `purchase`            | `user_id`, `customer_id` (null), `provider`, `account`, `environment`, `external_id`, `channel` (`app_store`, `play_store`, `test_store`, `web`, `admin`), `external_product_id`, `kind`, `period_start`, `period_end`, `trial_ends_at`, `access_ends_at`, `will_renew`, `billing_issue` (false by default), `scheduled_external_product_id`, `scheduled_at`, `ended_at`, `end_reason`, `provider_data` (json), `price_amount` (integer, null), `price_currency` (null), `missing_since` (null), `access_change_notified_at` (null), `checked_at` (null), `created_at` | (`provider`, `account`, `environment`, `external_id`) unique; index (`user_id`, `access_ends_at`); index (`access_ends_at`) where `ended_at` is null; index (`missing_since`) where `missing_since` is not null; index (`access_ends_at`) where `access_change_notified_at` is null or earlier than `access_ends_at`; index (`customer_id`); index (`created_at`); (`user_id`, `external_product_id`) unique where `provider` is `admin` and `ended_at` is null |
| `billing_customer`    | `provider`, `account`, `environment`, `external_customer_id`, `user_id`                                                                                                                                                                                                                                                                                                                                                                                     | (`provider`, `account`, `external_customer_id`, `environment`) unique; index (`user_id`)                                                                                                                                                                                                                                                                                                                                                  |
| `purchase_event`      | `purchase_id`, `user_id`, `type`, `state` (json), `actor_id` (null), `reason` (null), `provider_event_id` (null), `occurred_at`, `seq` (integer)                                                                                                                                                                                                                                                                                                            | index (`purchase_id`); index (`user_id`, `occurred_at`); index (`occurred_at`) |
| `provider_event`      | `provider`, `external_event_id`, `payload` (json), `status`, `attempts`, `next_attempt_at`, `received_at`, `processed_at`, `last_error` (null)                                                                                                                                                                                                                                                                                                                                   | (`provider`, `external_event_id`) unique; index (`next_attempt_at`) where `status` is `pending`; index (`received_at`)                                                                                                                                                                                                                                                                                                                    |
| `sync_limit`          | `user_id`, `started_at`, `calls` (integer) | (`user_id`) unique |

In `purchase`, `period_start`, `period_end`, `trial_ends_at`, `access_ends_at`,
`scheduled_external_product_id`, `scheduled_at`, `ended_at` and `end_reason` MAY be null. `created_at` is when the core first stored the row. A null
`access_ends_at` means lifetime access. `purchase` has no product column: a row's product is the
one `provider_product` maps its (`provider`, `account`, `external_product_id`) to.

#### Scenario: Same columns on both dialects

- **WHEN** the migrations are applied to an empty Postgres 18 database and to an empty SQLite
  database
- **THEN** both hold the eight tables with the same column names, the same unique keys and the
  same other indexes, as listed above, and no enum type exists on Postgres
