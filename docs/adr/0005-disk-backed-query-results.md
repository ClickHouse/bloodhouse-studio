# ADR 0005: Disk-Backed Query Results as Arrow Batches

- **Status:** Accepted
- **Date:** 2026-12-30

## Context

Studio Desktop decoded every row of a ClickHouse result into memory, at about 4.3 KB per row. An 8 million row query needed roughly 35 GB and failed at the 1 GiB response limit, after freezing the window.

## Decision

Stream ClickHouse results as `ArrowStream` with zstd, and append each record batch to a temporary file without decoding it. Keep only a small index and a few decoded batches in memory, and read one page at a time.

- **Types:** describe each query first, then let ClickHouse convert every type except numbers, booleans and strings with `toString()`. This works on every version tested (25.8 to 26.12), covers types Arrow cannot carry, and keeps ClickHouse's own date and time zone formatting.
- **Lifecycle:** a result file exists only while a tab refers to it. The app compares files with tabs after every update rather than relying on each action to clean up. Limits are 1 GB per result and 5 GB in total. Going over the total removes the least recently viewed results, whose tabs keep their last page and offer Reload.
- **Crash safety:** each run has its own locked folder. The next launch deletes folders whose lock is free.
- **Cancel:** send `KILL QUERY` for our own query ID, because closing the connection does not reliably stop a query.

## Alternatives Considered

1. **Cap the number of rows:** simple, but large results could not be browsed.
2. **JSON lines on disk:** reuses the existing decoder, but takes five times the space.
3. **RowBinary or Native:** export every type, but need decoders we would have to write and maintain.
4. **Raise the response limit:** replaces a clear error with very high memory use.

## Consequences

- Memory no longer grows with result size.
- Statements that cannot be described, such as `SHOW`, still use the JSON path and its limits.
- Results with a batch over 128 MB fall back to the JSON path when nothing has been shown yet.
- We depend on Blood's `arrow` package, which is marked early.
- PostgreSQL and Studio Web are unchanged.
