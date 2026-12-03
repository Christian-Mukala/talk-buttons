// Event log: every event is written to IndexedDB first, then sent in batches
// when the server is reachable. The server de-duplicates by id, so a batch
// that is sent twice does no harm.
import { api, getToken, ApiError } from "./api.js";
import { evAdd, evAll, evDelete, evCount } from "./db.js";
import { uuid } from "./util.js";

const BATCH = 50;
const MAX_QUEUE = 5000;

let flushing = false;
let flushTimer = null;

export async function logEvent(type, fields = {}) {
  const ev = { id: uuid(), t: new Date().toISOString(), type, ...fields };
  try {
    await evAdd(ev);
  } catch (e) {
    console.warn("could not queue event", e);
  }
  scheduleFlush(1200);
  return ev;
}

export function scheduleFlush(delay = 0) {
  clearTimeout(flushTimer);
  flushTimer = setTimeout(flushEvents, delay);
}

export function queueLength() {
  return evCount().catch(() => 0);
}

export async function flushEvents({ keepalive = false } = {}) {
  if (flushing || !getToken()) return;
  if (navigator.onLine === false) return;
  flushing = true;
  try {
    let all = await evAll();
    if (all.length > MAX_QUEUE) {
      // Never let a long offline stretch fill the phone: drop the oldest.
      const drop = all.slice(0, all.length - MAX_QUEUE).map((e) => e.id);
      await evDelete(drop);
      all = all.slice(drop.length);
    }
    while (all.length) {
      const batch = all.slice(0, BATCH);
      try {
        await api("/api/events", {
          method: "POST",
          body: { device_time: new Date().toISOString(), events: batch },
          keepalive
        });
      } catch (e) {
        const status = e instanceof ApiError ? e.status : 0;
        if (status === 400 || status === 413 || status === 422) {
          // The server will never accept this batch; keeping it would block the queue forever.
          console.warn("server refused an event batch, dropping it:", e.message);
        } else {
          return; // offline, auth problem or server trouble: keep everything, try again later
        }
      }
      await evDelete(batch.map((e) => e.id));
      all = all.slice(batch.length);
    }
  } catch (e) {
    console.warn("flush failed", e);
  } finally {
    flushing = false;
  }
}

export function startEventLoop() {
  window.addEventListener("online", () => scheduleFlush(500));
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flushEvents({ keepalive: true });
    else scheduleFlush(500);
  });
  window.addEventListener("pagehide", () => flushEvents({ keepalive: true }));
  setInterval(flushEvents, 30000);
  scheduleFlush(1000);
}
