// Runs timers for ticker.js. Browsers slow down the timers of a page in the background to one
// a second or less, but not those of a worker.
const running = new Map();
self.onmessage = ({ data: { id, ms } }) => {
  if (ms === null) { clearTimeout(running.get(id)); running.delete(id); return; }
  running.set(id, setTimeout(() => { running.delete(id); self.postMessage(id); }, ms));
};
