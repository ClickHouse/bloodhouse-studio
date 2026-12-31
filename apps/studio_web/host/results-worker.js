// Gives the Blood results worker (results.wasm) the browser features it cannot reach: fetch, private
// files and messages. Decisions about results are made in Blood.
importScripts("./results-cleanup.js");

const YIELD_MS = 8;
// ClickHouse needs a moment to give back the memory of the query that failed.
const MEMORY_RETRY_WAIT_MS = 1000;
const NO_STORAGE = 1;
const NO_SPACE = 2;
const enc = new TextEncoder();
const dec = new TextDecoder();

let ex;
let session;
let folder;
let token = "";
let working = false;
let scratch = 0;
let scratchSize = 0;
const files = new Map();
const names = new Map();
const fetches = new Map();
let nextFile = 1;

const view = (ptr, len) => new Uint8Array(ex.memory.buffer, ptr >>> 0, len >>> 0);
const text = (ptr, len) => dec.decode(view(ptr, len));

function withBytes(bytes, fn) {
  if (bytes.length > scratchSize) {
    if (scratch) ex.blood_free(scratch, scratchSize);
    scratchSize = Math.max(bytes.length, 65536);
    scratch = ex.blood_alloc(scratchSize, 16) >>> 0;
  }
  view(scratch, bytes.length).set(bytes);
  return fn(scratch, bytes.length);
}

// Lets waiting messages run first. setTimeout would add 4 ms each time.
const turn = new MessageChannel();
const turns = [];
turn.port1.onmessage = () => turns.shift()();
const nextTurn = () => new Promise((resolve) => {
  turns.push(resolve);
  turn.port2.postMessage(0);
});

const host = {
  host_open: (ptr, len) => names.get(text(ptr, len)) || 0,
  host_read: (file, at, ptr, len) => {
    try { return files.get(file).read(view(ptr, len), { at }); } catch { return -1; }
  },
  host_write: (file, at, ptr, len) => {
    try {
      return files.get(file).write(view(ptr, len), { at });
    } catch (err) {
      return err.name === "QuotaExceededError" ? -2 : -1;
    }
  },
  host_remove: (ptr, len) => {
    const name = text(ptr, len);
    const file = names.get(name);
    if (!file) return;
    files.get(file).close();
    files.delete(file);
    names.delete(name);
    folder.removeEntry(name).catch(() => {});
  },
  host_start_fetch: (id, ptr, len) => { runQuery(id, view(ptr, len).slice()); },
  host_stop_fetch: (id, ptr, len) => {
    fetches.get(id)?.abort();
    fetches.delete(id);
    request("cancel", view(ptr, len).slice()).catch(() => {});
  },
  host_post: (ptr, len) => {
    const bytes = view(ptr, len).slice();
    postMessage({ event: bytes }, [bytes.buffer]);
  },
  host_post_text: (ptr, len, textPtr, textLen) => {
    const bytes = view(ptr, len).slice();
    const body = view(textPtr, textLen).slice();
    postMessage({ event: bytes, text: body }, [bytes.buffer, body.buffer]);
  },
};

function request(route, body, signal) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  return fetch(`/api/v1/queries/${route}`, { method: "POST", headers, body, signal, cache: "no-store", redirect: "error" });
}

async function createFile(name) {
  const entry = await folder.getFileHandle(name, { create: true });
  return entry.createSyncAccessHandle();
}

async function runQuery(id, body) {
  const control = new AbortController();
  fetches.set(id, control);
  const wanted = () => fetches.get(id) === control;
  const name = `result-${id}.arrow`;
  const finish = (status, message = "") => {
    if (!wanted()) return;
    fetches.delete(id);
    withBytes(enc.encode(message), (p, n) => ex.results_finished(session, id, status, p, n, performance.now()));
  };

  // The query and its file start together, so opening the file costs no time.
  const opened = names.has(name) ? Promise.resolve(null) : createFile(name);
  const wait = JSON.parse(dec.decode(body)).low_memory ? MEMORY_RETRY_WAIT_MS : 0;
  const replied = wait
    ? new Promise((resolve) => { setTimeout(resolve, wait); }).then(() => request("stream", body, control.signal))
    : request("stream", body, control.signal);
  replied.catch(() => {});
  try {
    const file = await opened;
    if (file) {
      if (!wanted()) {
        file.close();
        folder.removeEntry(name).catch(() => {});
        return;
      }
      names.set(name, nextFile);
      files.set(nextFile++, file);
    }
  } catch (err) {
    control.abort();
    finish(err.name === "QuotaExceededError" ? NO_SPACE : NO_STORAGE);
    return;
  }

  try {
    const reply = await replied;
    if (!reply.ok) {
      finish(reply.status, await reply.text());
      return;
    }
    withBytes(enc.encode(reply.headers.get("X-ClickHouse-Summary") || ""), (p, n) => ex.results_scanned(session, id, p, n));
    const reader = reply.body.getReader();
    let since = performance.now();
    while (true) {
      const { done, value } = await reader.read();
      if (!wanted()) return;
      if (done) break;
      const more = withBytes(value, (p, n) => ex.results_chunk(session, id, p, n, performance.now()));
      if (!more) return;
      if (performance.now() - since > YIELD_MS) {
        await nextTurn();
        since = performance.now();
      }
    }
    finish(reply.status);
  } catch (err) {
    // Blood cannot continue after a trap, so the page starts a new worker.
    if (err instanceof WebAssembly.RuntimeError) throw err;
    finish(0);
  }
}

async function work() {
  if (working) return;
  working = true;
  while (ex.results_work(session, performance.now())) await nextTurn();
  working = false;
}

async function open({ folderName }) {
  const root = await navigator.storage.getDirectory();
  const results = await root.getDirectoryHandle(RESULTS_FOLDER, { create: true });
  folder = await results.getDirectoryHandle(folderName, { create: true });
  sweepResults().catch(() => {});
  const estimate = await navigator.storage.estimate().catch(() => ({}));
  const space = estimate.quota ? Math.max(0, estimate.quota - (estimate.usage || 0)) : Number.MAX_SAFE_INTEGER;
  const wasm = await (await fetch("./results.wasm")).arrayBuffer();
  ex = (await WebAssembly.instantiate(wasm, { env: host })).instance.exports;
  ex.__wasm_call_ctors?.();
  session = withBytes(enc.encode(folderName), (p, n) => ex.results_open(p, n, space));
}

self.addEventListener("unhandledrejection", () => postMessage({ crashed: true }));

let ready;
self.onmessage = async ({ data }) => {
  if (data.open) {
    ready = open(data.open);
    try {
      await ready;
      postMessage({ ready: true });
    } catch (err) {
      postMessage({ failed: String(err) });
    }
    return;
  }
  await ready;
  if (data.token !== undefined) token = data.token;
  if (!data.command) return;
  withBytes(data.command, (p, n) => ex.results_command(session, p, n, performance.now()));
  work();
};
