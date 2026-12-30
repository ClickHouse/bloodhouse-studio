// Deletes result folders whose page is gone. Every open page holds a Web Lock named after its folder, so
// a free lock means nobody needs the files. Runs as a service worker because that outlives a closing page,
// and is also loaded by the results worker to clear anything a crash left behind.
const RESULTS_FOLDER = "studio-results";
const SWEEP_TRIES = 20;
const SWEEP_PAUSE_MS = 200;

async function sweepOnce() {
  let results;
  try {
    results = await (await navigator.storage.getDirectory()).getDirectoryHandle(RESULTS_FOLDER);
  } catch {
    return true;
  }
  let clean = true;
  for await (const name of results.keys()) {
    await navigator.locks.request(name, { ifAvailable: true }, async (lock) => {
      if (!lock) return;
      try {
        await results.removeEntry(name, { recursive: true });
      } catch {
        // A stopped worker can keep its files open for a moment.
        clean = false;
      }
    });
  }
  return clean;
}

async function sweepResults() {
  for (let i = 0; i < SWEEP_TRIES; i++) {
    if (await sweepOnce()) return;
    await new Promise((resolve) => setTimeout(resolve, SWEEP_PAUSE_MS));
  }
}

if (typeof ServiceWorkerGlobalScope !== "undefined" && self instanceof ServiceWorkerGlobalScope) {
  self.addEventListener("install", () => self.skipWaiting());
  self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
  self.addEventListener("message", (event) => {
    if (event.data === "sweep") event.waitUntil(sweepResults());
  });
}
