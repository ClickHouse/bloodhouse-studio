# Disk-backed query results (Studio Desktop, ClickHouse)

**Status:** implemented on `feat/disk-backed-results`

## Problem

`SELECT * FROM default.nyc_taxi` (8.0M rows) fails in Studio Desktop. The JSON response is 1.79 GB and
the HTTP client stops at 1 GiB, discarding everything. Raising the cap is not a fix: decoded rows
cost about 4.3 KB each, so the full result would need roughly 35 GB of memory. Queries also run on
the UI thread, so the window freezes until they finish.

## Goal

- Browse the full `nyc_taxi` result with peak app memory under 500 MB.
- The first page appears as soon as it arrives, and loaded pages can be browsed while the rest streams.
- Cancel works.
- A result's file is deleted as soon as nothing can show it.

Out of scope: Studio Web, PostgreSQL results, and exporting full results to CSV or Parquet.

## Design

```
query -> DESCRIBE -> wrap awkward columns in toString() -> ArrowStream + zstd
      -> append each batch to the result file, undecoded -> index entry in memory
grid page -> find batch in index -> read it from disk -> decode -> 50 rows
```

- **Format:** `ArrowStream` with `output_format_arrow_compression_method=zstd`, decoded with Blood's
  `arrow` package.
- **Index:** per batch, `first_row`, `row_count`, `file_offset`, `byte_len`. The full table is 977 entries.
- **Decoded cache:** the last 4 batches used.
- **Types:** keep numbers, `Bool` and `String` native. Convert everything else with `toString()`,
  including `Date`, `DateTime`, `Enum`, `UUID`, `JSON`, `Variant`, `Dynamic`, `Map`, `Decimal*`, `Array` and `Tuple`.
  Headers show the original type from `DESCRIBE`. Aggregate states show a placeholder.
- **JSON path stays** for statements that cannot be wrapped (`SHOW`, `EXPLAIN`, DDL) and for results
  with a batch over 128 MB. It keeps today's limits.
- **UI contract:** `draw` cannot read files. `update` loads the visible page into the tab, and the tab
  holds only a result ID, the page's rows, the total so far, and a state
  (`Running`, `Complete`, `Capped`, `Cancelled`, `Failed`, `Released`).

## Result lifecycle

One rule: **a result file exists only while a tab refers to it.** After every update, the store
compares its files with the result IDs held by tabs and deletes the rest. This avoids relying on
each UI action to remember to clean up.

| Event | What happens |
|---|---|
| Query is re-run | Old result stays visible until the new one's first batch arrives, then is deleted |
| New run fails before any rows | New file is deleted, old result stays |
| Cancel, disk cap, disk full, or failure part-way | Rows already saved are kept and labelled incomplete |
| Tab closed | Query cancelled, file deleted |
| Service switched | Results kept, since its tabs are kept |
| Service's workspace removed | Queries cancelled, files deleted |
| Total cap reached | Least recently viewed finished results released first, never the visible one or one still running |
| App quits | Queries cancelled, whole run folder deleted |
| App crashes | Next launch deletes the leftover folder |

- **Caps:** 1 GB per result, 5 GB in total. If releasing old results does not free enough, the running
  query stops as `Capped`. There is no time-based expiry.
- **Crash cleanup:** each run uses `<spill_dir>/run-<id>/` and holds an exclusive lock on a file inside.
  At launch, any run folder whose lock can be taken is abandoned and is deleted. A second running copy
  of the app keeps its lock, so its files are safe.
- **Privacy:** folders are `0700` and files `0600`, because they contain query data.
- **Exports:** cell exports currently go to the spill folder and would be deleted with it. They move to
  `~/Downloads`.

### Returning to a released tab

Releasing a file must not leave an empty tab. The tab keeps its last viewed page, columns, row count,
page position and scroll in memory, so it looks the same when reopened.

- A bar above the grid says "Showing the last viewed page. The full result was removed to free disk
  space." with a **Reload** button.
- Next and Previous page, and search, are disabled until then. Copy works on the rows shown.
- Reload runs the query again with the same parameters, sorts and filters, keeps the current page on
  screen, and returns to the same page number once it has loaded.
- Queries are never re-run automatically, because they may be slow or costly. Rows can differ after
  Reload if the data changed or the query has no `ORDER BY`.

### Browsing while streaming

- The grid shows page 1 as soon as its batch is on disk. Any page already saved can be opened.
- The footer shows a live count, such as "1.2M rows so far", and the last page number grows with it.
- New rows never move the page being viewed. Next page on the last loaded page waits for more rows.
- A query with `ORDER BY` or aggregation may send nothing until ClickHouse finishes sorting, so it
  shows "Running" with Cancel until then.

### Loading states

Principles: respond to every click in the next frame, never blank out content that is already on
screen, never shift the layout, and never show a percentage we cannot know.

| Moment | What the user sees |
|---|---|
| Run clicked | Run becomes Cancel at once, in the same position and width |
| First 150 ms | Nothing else changes, so fast queries do not flicker |
| Waiting, no earlier result | Skeleton rows in the grid, with "Running" and a live timer |
| Waiting, earlier result on screen | Old rows stay, slightly dimmed, with a thin moving bar on the top edge of the grid |
| First rows arrive | Rows fade in over about 120 ms; real headers replace the skeleton without moving |
| Streaming | Rows at full strength; the thin bar continues; footer shows rows, size and time |
| Finished | Bar fades out; footer settles on the final count and time |
| Page not in memory | Current page stays until the next is ready; skeleton rows only after 100 ms |
| Next page not streamed yet | Skeleton rows with "Waiting for more rows" |
| Cancel clicked | "Cancelling" at once, then "Cancelled, 1.2M rows kept" |
| Failed part-way | Rows stay, with the error in a bar above the grid and a Retry button |
| Reload on a released tab | Same as "earlier result on screen" |
| Query running in another tab | Small activity dot on that tab, replaced by a done or failed mark until it is opened |

- Once shown, a skeleton or bar stays for at least 250 ms, so it never flashes.
- Footer numbers update at most 10 times a second and use fixed-width digits, so text does not jitter.
- With the system's reduced-motion setting on, the bar and skeletons are static and fades are instant.
- Animation runs only while something is loading, so an idle window uses no extra CPU.
- Status is always given as text too, not only by colour or motion.

## Tickets

### 1. Result store (`pkg/result_store`)
Blocked by: none

- Run folder, lock, launch sweep, append-only batch file, index, page reads, decoded cache.
- Per-result and total caps, `retain_only(live_ids)`, least-recently-viewed release.

Done when tests cover every lifecycle row above that does not need a UI, including two live run
folders, an abandoned one, and a page that spans two batches.

### 2. ClickHouse Arrow source (`pkg/engine_ch`, `pkg/result_view`)
Blocked by: none

- `DESCRIBE` the query with its bound parameters and choose native, text or placeholder per column.
- Extend the existing query wrapper to apply those choices together with sorts and filters.
- Split the HTTP body into Arrow messages without decoding row data.
- Detect errors ClickHouse sends part-way through a 200 response, and streams that end early.

Done when a type matrix passes against ClickHouse 26.3, 26.8 and the latest 26.x, and duplicate column
names, zero rows, `LIMIT` and `ORDER BY` give the same rows as today.

### 3. Paged grid on desktop (`apps/studio_desktop`, `apps/studio_ui`)
Blocked by: 1, 2

- Run ClickHouse queries through the new path, still on the UI thread.
- Load pages on demand, with row numbers and totals for the whole result.
- One result per tab, `retain_only` after every update, and run-folder removal on quit.
- Disable result search for these results until ticket 5.

Done when the full `nyc_taxi` query opens, first and last pages load, peak memory is under 500 MB, and
the spill folder is empty after closing the tab. **This fixes the reported bug.**

### 4. Background queries and Cancel
Blocked by: 3

- A worker task streams results and wakes the window; the UI thread only reads pages.
- Browsing while streaming, as described above, with live row count and size, and a Cancel button.
- All loading states above except the released-tab one, driven by one state per tab so they cannot disagree.
- Cancel sends `KILL QUERY` for our own query ID, then deletes or keeps the file per the table.
  Closing the connection alone did not stop the query in testing.
- Ignore messages from a query that has been replaced or whose tab has closed.

Done when page 1 of the full query appears while it is still streaming, page 2 opens before it finishes,
the window stays responsive, every loading state is covered by a test with a controlled clock and a
screenshot from the real app, a query under 150 ms shows no loading flash, `system.query_log` shows a cancelled query
stopped, and closing a tab mid-query leaves no file.

### 5. Search, copy and cell inspector
Blocked by: 4

- Search scans batches in the background, shows progress, and stops at 10,000 matches.
- Copy takes the current page, or up to 10,000 rows, and says which.
- JSON tab uses the first 1,000 rows, as today.
- The cell inspector reads large cells from their batch.

### 6. Lifecycle finish and real-app check
Blocked by: 4

- Released tabs and Reload, as described above, and total disk use in the footer.
- With small test caps, fill the limit across several tabs and return to each released one.
- Kill the app mid-query and confirm that relaunching clears its folder.
- Fill a small disk image and confirm saved rows are kept.
- ADR 0005 recording the format and lifecycle decisions; update `GLOSSARY.md` and `README.md`.

Every ticket also passes `blood check`, `blood lint`, `blood test` and a desktop build.

## Risks

- **Blood's `arrow` package is marked early.** It decoded all 8M rows correctly by count, but values have
  not been compared. Ticket 2 compares them with the JSON path.
- **Very wide rows** make large batches, which are held in memory while being received. The 128 MB limit
  bounds this.
- **`DESCRIBE` adds a request per query.** It took 3 ms locally, and will cost a round trip remotely.
- **Row order through the wrapper** held for all 8M rows on 25.8. Ticket 2 checks it on 26.x.

## Measurements (ClickHouse 25.8, local, full table)

| Format | Size |
|---|---|
| JSON (today) | 1,791 MB |
| Arrow + LZ4 | 441 MB |
| Arrow + zstd | 292 MB |
| Arrow + zstd, dates and enums as text | 358 MB |

Decoding one zstd batch of about 8,000 rows took 0.56 ms on average and 0.76 ms at worst.

## Result

Measured with the desktop app's own code against ClickHouse 25.8, full `nyc_taxi` table:

| | Before | After |
|---|---|---|
| Outcome | Fails after 4.8 s | 7,999,358 rows in 1.3 s |
| First rows | never | 34 ms |
| Peak memory, without a window | 7.1 GB before failing | 24 MB |
| Peak memory, real window | not measured | 430 MB, mostly graphics; app data about 60 MB |
| Last page | n/a | under 1 ms |

- 3.4 million cells compared with ClickHouse's own TSV output: no differences.
- A matrix of 23 column types matched on 25.8, 26.3, 26.8 and 26.12.
- Cancel, closing a tab and quitting each stopped the query on the server (error 394) and left no files.
- A crashed run's folder was deleted at the next launch.
- With a full disk, the rows already saved stayed usable.
