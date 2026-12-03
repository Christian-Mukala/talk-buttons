/* Talk Buttons service worker: caches the app shell so the app opens with no
   signal. Board data, photos and audio are cached by the page itself
   (see js/media.js and js/db.js), not here. */
importScripts("./version.js");

const SHELL_CACHE = "tb-shell-" + self.TB_VERSION;
const SHELL = [
  "./",
  "./index.html",
  "./styles.css",
  "./version.js",
  "./config.js",
  "./app.js",
  "./js/util.js",
  "./js/db.js",
  "./js/api.js",
  "./js/media.js",
  "./js/audio.js",
  "./js/events.js",
  "./js/listen.js",
  "./js/board.js",
  "./js/practice.js",
  "./js/admin.js",
  "./manifest.json",
  "./icons/icon-180.png",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/icon-512-maskable.png"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) =>
      // cache: "reload" skips the HTTP cache so a new version never installs stale files
      cache.addAll(SHELL.map((url) => new Request(url, { cache: "reload" })))
    )
  );
  // No skipWaiting here: the page tells us when it is idle (see app.js).
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((k) => k.startsWith("tb-shell-") && k !== SHELL_CACHE).map((k) => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("message", (event) => {
  if (event.data === "SKIP_WAITING") self.skipWaiting();
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  // Only the app's own files. API calls and media go straight to the network;
  // the page keeps its own offline copies of those.
  if (url.origin !== self.location.origin) return;
  if (!url.pathname.startsWith(new URL("./", self.location.href).pathname)) return;

  event.respondWith((async () => {
    const cache = await caches.open(SHELL_CACHE);
    const hit = await cache.match(req, { ignoreSearch: true });
    if (hit) return hit;
    try {
      return await fetch(req);
    } catch (err) {
      if (req.mode === "navigate") {
        const shell = await cache.match("./index.html");
        if (shell) return shell;
      }
      throw err;
    }
  })());
});
