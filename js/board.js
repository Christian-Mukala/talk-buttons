// The board: loaded from IndexedDB at start so the app works with no signal,
// refreshed from the server on open and every few minutes. When the server has
// a newer board, its photos and audio are downloaded BEFORE the new board is
// shown, so he never sees a half-loaded screen.
import { api, ApiError } from "./api.js";
import { kvGet, kvSet } from "./db.js";
import { ensureMedia, pruneMedia } from "./media.js";

export const store = {
  board: null,   // the board JSON exactly as the server sent it
  forYou: {}     // {"<hour>": [button ids]}
};

export function mediaPaths(board) {
  if (!board) return [];
  const s = board.settings || {};
  const out = [s.yes_audio, s.no_audio];
  for (const b of board.buttons || []) out.push(b.img, b.audio);
  return out.filter(Boolean);
}

function normalise(board) {
  board.settings = board.settings || {};
  board.tabs = (board.tabs || []).slice().sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  board.buttons = (board.buttons || []).slice().sort((a, b) => (a.slot ?? 0) - (b.slot ?? 0));
  return board;
}

export async function loadCachedBoard() {
  const [board, forYou] = await Promise.all([kvGet("board"), kvGet("forYou")]);
  if (board) {
    store.board = normalise(board);
    await ensureMedia(mediaPaths(board)); // turns stored files into blob URLs (and retries missing ones)
  }
  if (forYou && typeof forYou === "object") store.forYou = forYou;
  return !!board;
}

function sameBoard(a, b) {
  return a && b && a.version === b.version && a.updated === b.updated;
}

let refreshing = null;
let stuckKey = "";
let stuck = 0;
const MAX_STUCK = 3;

/**
 * Returns {changed, error}. `error` is an ApiError when the server could not
 * be reached or refused; the cached board keeps working either way.
 */
export function refreshBoard() {
  if (!refreshing) refreshing = doRefresh().finally(() => { refreshing = null; });
  return refreshing;
}

async function doRefresh() {
  let changed = false;
  let fresh;
  try {
    fresh = normalise(await api("/api/board"));
  } catch (e) {
    return { changed: false, error: e instanceof ApiError ? e : new ApiError(String(e), 0) };
  }

  const paths = mediaPaths(fresh);
  if (!sameBoard(store.board, fresh)) {
    const got = await ensureMedia(paths);
    // Swap only once the media is on the phone. A file the server itself does
    // not have (http) must not block the board forever; a network drop does,
    // unless there is nothing to show at all yet.
    const key = fresh.version + "|" + fresh.updated;
    stuck = key === stuckKey ? stuck + 1 : 1;
    stuckKey = key;
    // ...and if the same new board has failed to download fully several times
    // in a row while the server itself answers, show it anyway rather than
    // leave him on an old board for good.
    if (got.net === 0 || !store.board || stuck >= MAX_STUCK) {
      stuck = 0;
      stuckKey = "";
      store.board = fresh;
      await kvSet("board", fresh);
      changed = true;
      if (got.net === 0) pruneMedia(paths).catch(() => {});
    }
  } else {
    // Same version: just top up anything missing (e.g. iOS evicted a file).
    await ensureMedia(paths);
  }

  try {
    const fy = await api("/api/for-you");
    if (fy && typeof fy === "object" && JSON.stringify(fy) !== JSON.stringify(store.forYou)) {
      store.forYou = fy;
      await kvSet("forYou", fy);
      changed = true;
    }
  } catch (e) { /* keep the last known row */ }

  return { changed, error: null };
}
