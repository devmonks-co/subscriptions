## RENAMED Requirements

- FROM: `### Requirement: One test suite runs on both dialects`
- TO: `### Requirement: One test suite runs on every dialect`

## MODIFIED Requirements

### Requirement: One test suite runs on every dialect

Every database test of the packages SHALL run once against Postgres 18, once against SQLite and
once against Cloudflare D1 (Miniflare's local D1), from the same test file. A test SHALL NOT
branch on the dialect.

#### Scenario: The suite runs on Postgres, SQLite and D1

- **WHEN** the test command runs
- **THEN** each database test is reported three times, once per dialect, and all three runs must
  pass

## ADDED Requirements

### Requirement: Writes stay atomic and exclusive on D1

On D1, which has no interactive transaction, every store method that runs "in one transaction"
on the other dialects SHALL run as one `db.batch([...])` of statements that carry their own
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
