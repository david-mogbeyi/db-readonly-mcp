# Changelog

## 0.2.0

### Changed (may affect existing users)

- `date` and `timestamp` values are returned as stored, for example `2026-12-26`. They
  used to be converted to UTC, which could show the day before. `timestamptz` values are
  unchanged.
- `describe_table` returns an error for a table that doesn't exist or can't be read. It
  used to return an empty list.
- Queries run in a read-only transaction, so a `SELECT` that calls a function that writes
  now fails.
- When columns share a name, all of them are returned. The last keeps the name, as
  before, and earlier ones get a suffix such as `id_1`.

### Added

- `query_readonly` returns `truncated`, which is `true` when rows were left out.

### Fixed

- The row limit could be bypassed with a comment.
- A query could switch off the timeout for later queries.
- A dropped database connection stopped the server.
- Valid queries were rejected if they had a semicolon or a word such as `update` inside
  a value or name, or ended in a comment.
