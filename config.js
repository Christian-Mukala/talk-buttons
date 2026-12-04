// Where the server lives. Nothing personal belongs in this file.
const DEFAULT_API_BASE = "https://macmini.taila66173.ts.net:10000/aac";

// Admin phones show the same board. By default their taps are NOT logged as
// usage (tap / yes / no / practice ...), so testing from the admin phone does
// not pollute the learner's numbers or fire urgent pings. Set to true to log.
export const ADMIN_LOGS_USAGE = true; // logged as the admin phone; "His week" keeps them apart (My testing view)

function isLocalHost(hostname) {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

// ?api=<url> override, for local testing only. It is honoured only when the
// page itself runs on localhost or the target is a localhost server, so a
// crafted link to the public site can never send the saved token elsewhere.
function resolveApiBase() {
  try {
    const raw = new URLSearchParams(location.search).get("api");
    if (raw) {
      const u = new URL(raw, location.href);
      const okProto = u.protocol === "https:" || u.protocol === "http:";
      if (okProto && (isLocalHost(location.hostname) || isLocalHost(u.hostname))) {
        return u.href.replace(/\/+$/, "");
      }
    }
  } catch (e) { /* fall through to the default */ }
  return DEFAULT_API_BASE;
}

export const API_BASE = resolveApiBase();
export const APP_VERSION = (typeof self !== "undefined" && self.TB_VERSION) || "dev";
