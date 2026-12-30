# Disk-backed query results on the web (OPFS)

**Status:** implemented. Follows [disk-backed-results.md](disk-backed-results.md), which did this for Studio Desktop.
The decision is recorded in [ADR 0006](../../docs/adr/0006-disk-backed-results-on-the-web.md).

What differs from the plan below:

- **Storage and session code (W2).** The worker gives `pkg/result_store` an OPFS version of Blood's standard
  file service, so storage code is shared as it is. The web's session logic is a new package,
  `pkg/result_session`. Desktop keeps its own, because it runs queries on threads rather than in callbacks.
- **Cancel** is `POST /api/v1/queries/cancel` with the ID in the body.
- **Column names and types** travel in the Arrow column names, not in a header.
- **Limit per person** is 8 streams at a time, not 4.
- **PostgreSQL** errors describe the kind of problem, because the driver does not pass on the original message.

## Problem

Measured against the running dev stack:

- `SELECT * FROM default.nyc_taxi` works at 30,000 rows and fails at 60,000 with "database query
  execution failed". The server buffers ClickHouse's whole response and has a size limit.
- Queries are cut off at 10 s.
- **The server handles one request at a time.** A health check sent during a 3 s query waited 2.6 s, so
  one user's slow query stalls everyone. A Cancel request would be stuck behind the query it cancels.
- The browser parses the full JSON result on its main thread.

OPFS alone fixes none of the first three, so the server changes come first.

## Goal

- The full `nyc_taxi` result (8.0M rows) opens in the browser, with first rows while it streams.
- **The main thread never does work proportional to the result size.** No task over 50 ms, and no missed
  frames caused by loading, paging, searching or copying.
- Behaves like desktop: same limits, loading states, wording and lifecycle. Any difference is listed below.
- Arrow is the only result format the browser handles.
- ClickHouse's own error messages are shown.
- One user's query does not delay another request.

Out of scope: streaming PostgreSQL results, browsers without OPFS, moving the whole UI off the main thread, and keeping results after a
page reload.

## Prototype

Throwaway page using the desktop's `pkg/result_store` compiled to WebAssembly without changes, streaming
straight from ClickHouse 25.8 into OPFS (Chromium 158, local):

| | Result |
|---|---|
| Full table | 7,999,358 rows, 358 MB, in 1.4 s |
| First batch stored | 14 ms |
| Splitting batches / writing to OPFS | 34 ms / 68 ms in total |
| Read and decode one page | 1.0 ms average, 4.2 ms worst |
| Worst main-thread frame while streaming | 6.4 ms |
| WebAssembly memory | 76 MB, mostly fixed buffers |
| Module size | 357 KB |

Not covered: Safari, Firefox, and the path through our server.

A second prototype tested cleanup in Chromium with files still open for writing. Closing the browser tab,
leaving for another site, and reloading each deleted a 315 MB file by the first check, within about
100 ms. Pages closed at six different moments while starting left nothing behind, and a page that stayed
open kept its results throughout.

17 kinds of statement that cannot be described (`SHOW`, `EXPLAIN`, `DESCRIBE`, `EXISTS`, `SET`, DDL)
all worked with `ArrowStream` on 25.8, so the web needs no JSON path.

## Design

```
ClickHouse --Arrow--> server (pipe, no buffering) --> worker: split -> OPFS file + index
                                                        |  pages, search, copy
main thread: Studio UI  <---- small messages -----------+
```

### What runs where

| Main thread | Results worker |
|---|---|
| Studio UI and drawing | Fetching the response |
| One page of rows (50) | Splitting and storing batches |
| Progress, at most 10 messages a second | Reading and decoding pages |
| | Search, copy text, JSON text, cell values |
| | Index, size limits, deletion |

- One dedicated worker per browser tab. Requests carry an ID, and stale replies are ignored.
- The worker yields between batches and handles page requests first, so paging stays quick during a
  download or search. OPFS allows one open handle per file, so a second worker could not share it.
- `fetch` reads only as fast as the worker stores. That backpressure reaches ClickHouse through the pipe.
- Copy uses a `ClipboardItem` holding a promise, so text built in the worker still counts as the user's click.
- Pages arrive asynchronously, so the UI keeps the current page until the next is ready and shows
  placeholders only after 100 ms. Desktop has this in its spec but never needed it.

### Blood and JavaScript

Everything that makes a decision is written in Blood. JavaScript only calls browser features that
WebAssembly cannot reach by itself, and holds no result state or rules.

| Blood | JavaScript |
|---|---|
| Server: streaming, access checks, cancel | Start the worker and load its WebAssembly module |
| Arrow splitting and decoding, index, paging | `fetch`, passing each chunk to Blood |
| Search, copy text, JSON text, cell values | Open OPFS files; read and write when Blood asks |
| Limits, what to delete and when | Web Locks and page-close events |
| Run states, loading states, all UI | Passing messages between page and worker |
| | The cleanup service worker |

The service worker stays plain JavaScript because it must start instantly while a page is closing. The new
files are listed in `.project/convert-to-blood.md`. The query-running code in `host.js` moves to Blood.

### Server

- New `POST /api/v1/queries/stream`, with the same checks as `/execute`: origin, authentication, admin
  rule, active connection, and saved-query signature.
- It describes the query, applies the same text conversion as desktop, and returns `Outcome.Pipe`, which
  splices ClickHouse's response to the browser with backpressure. This needs the server to move from
  `http.App` to `http.Exchange` with `PipeLane.Live`. `Exchange.FromApp` keeps existing routes as they are.
- Column names and types go in a response header, or as a first frame when too long for a header.
- Statements that cannot be described are sent as they are, also as `ArrowStream`. An explicit `FORMAT`
  clause is refused with a clear message.
- PostgreSQL results are still read whole by the server, then encoded as Arrow with Blood's `arrow`
  package, so the browser has one path for both engines.
- **Errors:** ClickHouse's message is passed through, both before and part-way through a result, to anyone
  allowed to run the query. Errors about reaching the server stay generic, so addresses and credentials
  are not revealed.
- Database credentials never reach the browser, and ClickHouse's own response headers are removed.
- New `POST /api/v1/queries/{id}/cancel` sends `KILL QUERY`. Query IDs include the user, and only the user
  who started a query can cancel it. When the browser disconnects, the server also cancels the query.
- Other query routes move to `BodyPlan.Worker`, so they stop blocking the server.

### Storage

- `pkg/result_store` reads and writes through a small service with two versions: files (desktop) and OPFS.
  The index, paging, search and lifecycle code stay shared.
- **OPFS is required:** Chrome 108, Firefox 111 or Safari 16.4, over HTTPS or localhost. Without it, such as
  in Safari private windows, Studio still opens and says results need a browser with private file storage.
  There is no second storage path to maintain.

### Lifecycle

**Same rule as desktop: a result exists only while a query tab refers to it.** Nothing is deleted on a
timer, and nothing is kept for later.

| Event | Desktop | Web |
|---|---|---|
| Query tab closed | Query cancelled, file deleted | Same |
| Query run again | Old file deleted once new rows arrive | Same |
| Over the total limit | Least recently viewed results released | Same |
| App or browser tab closed | Everything cancelled and deleted | Same |
| Page reloaded, or left for another site | n/a | Same as closing |
| App, browser or computer crashes | Deleted at next launch | Deleted when Studio next opens |

How closing works on the web:

1. Before creating anything, the page takes a Web Lock named after its own OPFS folder and registers its
   `pagehide` handler. Doing this first matters: an earlier prototype that did it later left folders
   behind when a page was reloaded while starting.
2. On `pagehide`, the page stops its worker, releases the lock and messages a small service worker.
3. The service worker outlives the page. It deletes every folder whose lock is free, so it also clears
   anything missed earlier. Folders of open Studio pages keep their lock and are never touched.
4. The dropped connection makes the server cancel running queries.
5. If the user returns with the Back button, their tabs show the released state with Reload.

The service worker only does cleanup. It does not intercept requests or cache anything.

- **Limits:** 1 GB per result and 5 GB in total, as on desktop, or less if the browser allows less. A quota
  error is treated like a full disk: saved rows are kept.
- **Browser evicts our storage:** the tab becomes a released result, with its last page and Reload.
- Signing out or changing the access token deletes everything.

### Security policy

Inline workers are blocked by our Content Security Policy, which is right. The results worker and service worker are separate
files served by us, already allowed by `default-src 'self'`. No policy change is needed.

## Tickets

### W1. Server streaming and concurrency
Blocked by: none

- Move to `Exchange` with `PipeLane.Live`; run other query routes on workers.
- Stream and cancel routes, column description, header filtering, no 10 s limit on streams.
- `ConnectionRouter` gains one operation that builds the upstream request without exposing credentials.

Done when `curl` streams all 8M rows with server memory under 100 MB, a health check during a slow query
answers in under 50 ms, cancel and disconnect both stop the query, and tests cover each access rule.

### W2. Shared storage and session code
Blocked by: none

- Storage service with a file version and a test version; desktop behaviour unchanged.
- Move the result session logic (events, limits, page loading, search, copy) from `apps/studio_desktop`
  into a shared package, with asynchronous page loading.

Done when all existing desktop tests pass unmodified in intent, and the full table still loads in the
desktop app at the same speed.

### W3. Results worker
Blocked by: W1, W2

- `apps/studio_web_worker` compiled to WebAssembly, with a thin `results-worker.js` for `fetch`, OPFS and
  messages. OPFS storage, Web Locks, the cleanup service worker, and cleanup on opening.
- Track the new JavaScript in `.project/convert-to-blood.md`.

Done when a test page streams, pages and searches in Chrome, Firefox and Safari, and closing, reloading or
leaving it mid-query leaves no files and no running query in each of them.

### W4. Studio Web integration
Blocked by: W3

- `run`, `run_sql`, Cancel, Reload and paging go through the worker. All desktop loading states.
- All results, including PostgreSQL and `SHOW`, go through the worker as Arrow. Remove the JSON result path.

Done when the full table opens with no main-thread task over 50 ms, checked by a performance trace in
Chrome, page 2 opens while streaming, and each loading state matches a desktop screenshot. **This is the first releasable point.**

### W5. Search, copy, JSON and large cells
Blocked by: W4

### W6. Hardening
Blocked by: W4

- Two pages open at once, browser crash, quota exceeded, eviction, sign-out, sleep and network loss mid-query.
- Mobile layout and memory on a phone.
- Compare 1M+ cells with ClickHouse's own output through the whole path.
- ADR 0006 and README.

W1 and W2 can be built in parallel.

## Risks

- **Moving the server to `Exchange` touches every route.** Existing API tests must pass before adding streams.
- **`PipeLane` resolves host names on the server's main thread.** A slow DNS lookup could briefly stall it.
- **Safari and Firefox are untested,** including cleanup by the service worker. W3 proves both before the UI
  depends on them.
- **Background tabs** may be slowed by the browser. Downloads continue, but progress may update late.
- **Many users downloading 1 GB results** uses real server bandwidth. A per-user limit on concurrent
  streams (4, as on desktop) is part of W1.
