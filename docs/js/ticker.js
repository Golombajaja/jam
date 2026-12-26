// Timers that stay punctual while the screen is locked. The next song has to start at the
// same moment on every phone, and a page in the background gets its own timers up to a second late.
let worker; // undefined = not tried yet, null = not available
let nextId = 1;
const waiting = new Map(); // id → { fn, at }

function run(id) {
  const t = waiting.get(id);
  waiting.delete(id);
  t?.fn();
}

function startWorker() {
  worker = null;
  if (typeof Worker === 'undefined') return;
  try {
    worker = new Worker(new URL('./timer-worker.js', import.meta.url));
    worker.onmessage = (e) => run(e.data);
    worker.onerror = () => {
      // e.g. the file didn't arrive: carry on with the page's own timers
      worker = null;
      for (const [id, t] of waiting) setTimeout(() => run(id), Math.max(0, t.at - Date.now()));
    };
  } catch { worker = null; }
}

// Calls fn once after ms. Returns a function that calls it off.
export function later(fn, ms) {
  if (worker === undefined) startWorker();
  const id = nextId++;
  waiting.set(id, { fn, at: Date.now() + ms });
  let own;
  if (worker) worker.postMessage({ id, ms }); else own = setTimeout(() => run(id), ms);
  return () => {
    if (!waiting.delete(id)) return;
    if (own !== undefined) clearTimeout(own); else worker?.postMessage({ id, ms: null });
  };
}
