// IndexedDB wrapper: a key/value store, the event queue and practice streaks.
// If IndexedDB is unavailable the app still runs from memory for this session.

const DB_NAME = "talk-buttons";
const DB_VERSION = 1;
const STORES = { kv: null, events: "id", practice: "id" };

let dbPromise = null;
const mem = { kv: new Map(), events: new Map(), practice: new Map() };
let useMemory = false;

function open() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    let req;
    try {
      req = indexedDB.open(DB_NAME, DB_VERSION);
    } catch (e) {
      useMemory = true;
      return resolve(null);
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const [name, keyPath] of Object.entries(STORES)) {
        if (!db.objectStoreNames.contains(name)) {
          db.createObjectStore(name, keyPath ? { keyPath } : undefined);
        }
      }
    };
    req.onsuccess = () => {
      req.result.onversionchange = () => req.result.close();
      resolve(req.result);
    };
    req.onerror = () => { useMemory = true; resolve(null); };
    req.onblocked = () => { useMemory = true; resolve(null); };
  });
  return dbPromise;
}

function run(store, mode, fn) {
  return open().then((db) => {
    if (!db || useMemory) return fn(null);
    return new Promise((resolve, reject) => {
      const tx = db.transaction(store, mode);
      let result;
      try {
        result = fn(tx.objectStore(store));
      } catch (e) { return reject(e); }
      tx.oncomplete = () => resolve(result && "result" in result ? result.result : result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  });
}

// ---- key/value ----
export function kvGet(key) {
  return run("kv", "readonly", (s) => (s ? s.get(key) : mem.kv.get(key)));
}
export function kvSet(key, value) {
  return run("kv", "readwrite", (s) => { if (s) s.put(value, key); else mem.kv.set(key, value); });
}
export function kvDel(key) {
  return run("kv", "readwrite", (s) => { if (s) s.delete(key); else mem.kv.delete(key); });
}

// ---- event queue (keyed by event id, so a retry can never duplicate) ----
export function evAdd(ev) {
  return run("events", "readwrite", (s) => { if (s) s.put(ev); else mem.events.set(ev.id, ev); });
}
export function evAll() {
  return run("events", "readonly", (s) => (s ? s.getAll() : [...mem.events.values()]))
    .then((list) => (list || []).sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0)));
}
export function evDelete(ids) {
  return run("events", "readwrite", (s) => {
    for (const id of ids) { if (s) s.delete(id); else mem.events.delete(id); }
  });
}
export function evCount() {
  return run("events", "readonly", (s) => (s ? s.count() : mem.events.size));
}

// ---- practice streak state, one record per button ----
export function prAll() {
  return run("practice", "readonly", (s) => (s ? s.getAll() : [...mem.practice.values()]))
    .then((list) => list || []);
}
export function prPut(rec) {
  return run("practice", "readwrite", (s) => { if (s) s.put(rec); else mem.practice.set(rec.id, rec); });
}
