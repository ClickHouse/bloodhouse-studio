// Page side of the results worker: starts it, passes messages, and makes sure nothing outlives the page.
const supported = () => Boolean(
  window.isSecureContext && navigator.storage?.getDirectory && navigator.locks && window.Worker,
);

export function openResults({ onEvent, onText, onLost, onUnavailable }) {
  let worker = null;
  let release = null;
  let folderName = "";
  let token = "";
  let starting = false;
  let usable = false;
  let registration = null;

  function close() {
    if (!worker) return;
    worker.terminate();
    worker = null;
    release?.();
    release = null;
    registration?.active?.postMessage({ closing: folderName });
  }

  // A worker that never became usable would only fail again.
  function recover() {
    if (!worker) return;
    close();
    onLost();
    if (usable) start();
    else onUnavailable();
  }

  function start() {
    starting = true;
    usable = false;
    folderName = crypto.randomUUID();
    // The lock comes before the folder. Without it, another page could delete a folder still in use.
    navigator.locks.request(folderName, () => new Promise((resolve) => {
      release = resolve;
      starting = false;
      worker = new Worker("./results-worker.js");
      worker.onmessage = ({ data }) => {
        if (data.ready) {
          usable = true;
        } else if (data.failed || data.crashed) {
          recover();
        } else if (data.text) {
          onText(data.event, data.text);
        } else if (data.event) {
          onEvent(data.event);
        }
      };
      worker.onerror = recover;
      worker.postMessage({ open: { folderName } });
      worker.postMessage({ token });
      for (const command of waiting.splice(0)) worker.postMessage({ command });
    }));
  }

  const waiting = [];
  if (!supported()) {
    onUnavailable();
    return { send() {}, setToken() {} };
  }
  window.addEventListener("pagehide", close);
  window.addEventListener("pageshow", (event) => {
    if (!event.persisted || worker || starting) return;
    onLost();
    start();
  });
  navigator.serviceWorker?.register("./results-cleanup.js").then((r) => { registration = r; }, () => {});
  start();

  return {
    send(command) {
      if (worker) worker.postMessage({ command });
      else waiting.push(command);
    },
    setToken(next) {
      token = next;
      worker?.postMessage({ token });
    },
  };
}
