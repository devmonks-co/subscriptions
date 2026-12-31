## ADDED Requirements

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
