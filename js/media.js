// Offline copies of photos and audio.
// Files are kept in the Cache API under their full URL and handed to the page
// as blob: URLs, so <img> and <audio> never depend on the network (or on the
// service worker answering range requests, which iOS audio is picky about).
import { API_BASE } from "../config.js";

const CACHE_NAME = "tb-media-v1";
const urls = new Map();     // absolute URL -> blob: URL
const memBlobs = new Map(); // fallback when the Cache API is missing

export function abs(path) {
  if (!path) return "";
  if (/^(https?:|blob:|data:)/.test(path)) return path;
  return API_BASE + (path.startsWith("/") ? path : "/" + path);
}

/** Synchronous: the offline blob URL for a media path, or "" if not stored yet. */
export function mediaUrl(path) {
  return (path && urls.get(abs(path))) || "";
}

async function openCache() {
  if (typeof caches === "undefined") return null;
  try { return await caches.open(CACHE_NAME); } catch (e) { return null; }
}

async function ensureOne(cache, path) {
  const url = abs(path);
  if (urls.has(url)) return "ok";
  try {
    if (cache) {
      const hit = await cache.match(url);
      if (hit) {
        urls.set(url, URL.createObjectURL(await hit.blob()));
        return "ok";
      }
    } else if (memBlobs.has(url)) {
      return "ok";
    }
    let res;
    try {
      // "no-store": skip the browser's HTTP cache. A copy cached earlier by an
      // <img>/<audio> tag carries no CORS headers and would make this fail.
      res = await fetch(url, { mode: "cors", credentials: "omit", cache: "no-store" });
    } catch (e) {
      return "net";
    }
    if (!res.ok) return "http";
    const blob = await res.blob();
    if (cache) {
      try { await cache.put(url, new Response(blob, { headers: { "Content-Type": blob.type || "application/octet-stream" } })); }
      catch (e) { /* storage full: still usable this session */ }
    } else {
      memBlobs.set(url, blob);
    }
    urls.set(url, URL.createObjectURL(blob));
    return "ok";
  } catch (e) {
    return "net";
  }
}

/**
 * Make sure every path is stored and has a blob URL.
 * Returns counts: ok, net (could not reach), http (server said no, e.g. 404).
 */
export async function ensureMedia(paths) {
  const list = [...new Set(paths.filter(Boolean))];
  const cache = await openCache();
  const out = { ok: 0, net: 0, http: 0 };
  let i = 0;
  const worker = async () => {
    while (i < list.length) {
      const path = list[i++];
      out[await ensureOne(cache, path)]++;
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, list.length) }, worker));
  return out;
}

/** Drop stored media the current board no longer uses. */
export async function pruneMedia(keepPaths) {
  const keep = new Set(keepPaths.filter(Boolean).map(abs));
  const cache = await openCache();
  if (cache) {
    for (const req of await cache.keys()) {
      if (!keep.has(req.url)) await cache.delete(req);
    }
  }
  for (const [url, blobUrl] of urls) {
    if (!keep.has(url)) {
      URL.revokeObjectURL(blobUrl);
      urls.delete(url);
      memBlobs.delete(url);
    }
  }
}
