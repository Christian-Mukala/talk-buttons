// Single source of truth for the app version.
// Loaded by index.html (classic script) and by sw.js (importScripts).
// Bump this on every release: it renames the shell cache, which makes
// phones pick up the new files on their own.
self.TB_VERSION = "1.2.0";
