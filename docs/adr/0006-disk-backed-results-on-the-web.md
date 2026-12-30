# ADR 0006: Disk-Backed Query Results on the Web

- **Status:** Accepted
- **Date:** 2026-12-30

## Context

Studio Web failed above roughly 30,000 to 60,000 rows of `nyc_taxi`, because the server read ClickHouse's whole response into memory first. Queries stopped at 10 s, the server handled one request at a time, and the browser parsed the full result on its main thread.

## Decision

Bring [ADR 0005](0005-disk-backed-query-results.md) to the browser, with the same limits and lifecycle.

- **Server:** pipe ClickHouse's compressed Arrow response straight to the browser. Run every other database request on worker threads, so one slow query does not hold up the rest. Stop the query when its browser disconnects.
- **Browser:** one web worker, written in Blood, receives the result, saves it in the browser's private storage (OPFS) and reads pages, searches and copied text back. The main thread only draws and handles one page of rows.
- **Column names and types** travel in the Arrow column names, so the stream needs no extra header.
- **Cleanup:** each page holds a Web Lock named after its folder. When the page goes away, a small service worker deletes every folder whose lock is free. Opening Studio does the same, which covers crashes.
- **Arrow is the only result format in the browser.** The server encodes PostgreSQL rows as Arrow too.
- **OPFS is required:** Chrome 108, Firefox 111 or Safari 16.4.

## Alternatives Considered

1. **Page through results on the server:** needs server disk or repeated queries, and page order can change between queries.
2. **IndexedDB:** works in more browsers, but is slower and would be a second storage path to maintain.
3. **Clean up in the page itself:** a closing page has no time for asynchronous work. It left files behind in tests.
4. **Delete old results on a timer:** keeps data longer than needed.

## Consequences

- 8 million rows open in 1.6 s with no main-thread task over 50 ms, using about 11 MB of server memory.
- `/api/v1/queries/execute` and MCP still return JSON and keep their limits.
- PostgreSQL results are still read whole by the server, within its existing limits.
- PostgreSQL's own error messages are not shown, because the driver reports only the kind of error.
- Each person can stream up to 8 queries at a time.
