// Deletes result folders whose page is gone. Every open page holds a Web Lock named after its folder, so
// a free lock means nobody needs the files. Runs as a service worker because that outlives a closing page,
// and is also loaded by the results worker to clear anything a crash left behind.
const RESULTS_FOLDER = "studio-results";
const SWEEP_TRIES = 20;
const SWEEP_PAUSE_MS = 200;

// Returns whether everything that can go is gone. `closing` is a folder whose page is on its way out.
async function sweepOnce(closing) {
  let results;
  try {
    results = await (await navigator.storage.getDirectory()).getDirectoryHandle(RESULTS_FOLDER);
  } catch {
    return true;
  }
  let clean = true;
  for await (const name of results.keys()) {
    await navigator.locks.request(name, { ifAvailable: true }, async (lock) => {
      if (!lock) {
        // The page's message can arrive before its lock is let go.
        if (name === closing) clean = false;
        return;
      }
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

async function sweepResults(closing) {
  for (let i = 0; i < SWEEP_TRIES; i++) {
    if (await sweepOnce(closing)) return;
    await new Promise((resolve) => setTimeout(resolve, SWEEP_PAUSE_MS));
  }
}

if (typeof ServiceWorkerGlobalScope !== "undefined" && self instanceof ServiceWorkerGlobalScope) {
  self.addEventListener("install", () => self.skipWaiting());
  self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
  self.addEventListener("message", (event) => {
    if (event.data?.closing) event.waitUntil(sweepResults(event.data.closing));
  });
}
