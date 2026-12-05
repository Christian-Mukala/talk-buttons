// Talk Buttons: main app (the learner's screen, plus the admin entry points).
import { API_BASE, APP_VERSION, ADMIN_LOGS_USAGE } from "./config.js";
import { h, clear, icon, svgEl, uuid, onLongPress } from "./js/util.js";
import { kvGet, kvSet, kvDel } from "./js/db.js";
import { api, setToken, ApiError } from "./js/api.js";
import { mediaUrl, abs } from "./js/media.js";
import { setupAudio, speak, stopSpeaking, isSpeaking } from "./js/audio.js";
import { logEvent, flushEvents, startEventLoop, queueLength } from "./js/events.js";
import { store, loadCachedBoard, refreshBoard } from "./js/board.js";
import { startMic, stopMic, micReady, micInfo, capture, wavBase64 } from "./js/listen.js";
import { openPractice } from "./js/practice.js";
import { openEditor, openStats } from "./js/admin.js";

const REFRESH_MS = 5 * 60 * 1000;
const TEACH_MS = 10 * 60 * 1000;
const PROFILE_HOLD_MS = 2000;
const NOW_HOLD_MS = 600;
const LISTEN_SETTLE_MS = 300;   // ignore the mic this long after the phone stops speaking
const LISTEN_TIMEOUT_MS = 8000; // give up on /api/listen after this
const HEARD_YESNO_MS = 12000;   // the big Yes / No goes back by itself after this
const HEARD_BUBBLE_MS = 6000;
// Events that describe the learner's own use. Not logged from an admin phone
// unless ADMIN_LOGS_USAGE is switched on in config.js.
const USAGE_EVENTS = new Set(["tap", "yes", "no", "repeat", "wait_end", "say_again", "tab_open", "practice", "conv_end", "heard"]);

const $ = (id) => document.getElementById(id);
const el = {
  app: $("app"), banner: $("banner"), top: $("top"), content: $("content"),
  nowbar: $("nowbar"), corebar: $("corebar"), yes: $("yes"), no: $("no"), tabs: $("tabs"),
  screen: $("screen"), toast: $("toast")
};

const S = {
  token: null,
  role: null,          // "device" | "admin" | null (not known yet)
  name: "",
  started: false,
  tab: null,           // current tab id
  stack: [],           // tabs to go Back to
  autoOpened: false,   // current tab was opened by a button's `opens`
  now: null,           // what the "now saying" bar shows
  wait: null,          // the waiting window after something was said (see sayButton)
  listening: false,    // the Listening switch (helper menu); remembered
  choice: null,        // button ids to show alone after an "X or Y?" question
  lastButtonId: "",    // the last real button he spoke (context for /api/listen)
  offerAgain: false,
  conv: null,          // {id, turns, timer}
  teachUntil: 0,
  teachTimer: null,
  edit: false,
  screenName: null,    // name of the full-screen overlay that is open
  screenClose: null,
  lastTouch: Date.now(),
  hour: new Date().getHours()
};

// ---------------------------------------------------------------- helpers

const board = () => store.board;
const settings = () => (store.board && store.board.settings) || {};
const isAdmin = () => S.role === "admin";
const teachOn = () => S.teachUntil > Date.now();
const mode = () => (teachOn() ? "modeled" : "independent");
const tabById = (id) => (board() ? board().tabs.find((t) => t.id === id) : null);
const buttonById = (id) => (board() ? board().buttons.find((b) => b.id === id) : null);
const buttonsOf = (tabId) => (board() ? board().buttons.filter((b) => b.tab === tabId) : []);
const navTabs = () => (board() ? board().tabs.filter((t) => t.in_nav) : []);
const homeTab = () => navTabs().find((t) => t.id === "home") || navTabs()[0] || (board() && board().tabs[0]) || null;
const isBodyTab = (tab) => !!tab && (tab.id === "body" || tab.icon === "body");
const secs = (value, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

function log(type, fields) {
  if (isAdmin() && !ADMIN_LOGS_USAGE && USAGE_EVENTS.has(type)) return;
  logEvent(type, fields);
}

function touched() { S.lastTouch = Date.now(); }

let toastTimer = null;
function toast(message, ms = 3200) {
  el.toast.textContent = message;
  el.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.toast.hidden = true; }, ms);
}

/** Photo tile for a button. Falls back to a neutral placeholder. */
function photo(b, cls = "") {
  const wrap = h("span", { class: "ph " + cls });
  const placeholder = () => {
    wrap.classList.add("empty");
    if (b && b.kind === "nothere") wrap.classList.add("nothere");
    wrap.append(icon(b && b.kind === "nothere" ? "question" : "picture", 40));
  };
  if (b && b.img) {
    const img = h("img", { alt: "", draggable: "false", decoding: "async" });
    img.addEventListener("error", () => { img.remove(); placeholder(); }, { once: true });
    img.src = mediaUrl(b.img) || abs(b.img);
    wrap.append(img);
  } else {
    placeholder();
  }
  return wrap;
}

// ---------------------------------------------------------------- overlays

function openScreen(name, node, onClose) {
  closeScreen();
  // Listening only makes sense while the board (or the big words) is showing.
  if (name !== "bigwords" && S.wait && S.wait.listening) {
    endWait();
    renderNow();
    markButtons();
  }
  S.screenName = name;
  S.screenClose = onClose || null;
  clear(el.screen).append(node);
  el.screen.hidden = false;
  el.app.setAttribute("aria-hidden", "true");
  el.app.inert = true;
}

function closeScreen() {
  if (!S.screenName) return;
  const done = S.screenClose;
  S.screenName = null;
  S.screenClose = null;
  clear(el.screen);
  el.screen.hidden = true;
  el.app.removeAttribute("aria-hidden");
  el.app.inert = false;
  if (done) done();
}

// What practice.js and admin.js are allowed to use.
const ctx = {
  store, h, clear, icon, photo, speak, stopSpeaking, toast, log,
  openScreen, closeScreen,
  isAdmin,
  refresh: () => refreshAndRender(),
  version: APP_VERSION
};

// ---------------------------------------------------------------- speaking

function bumpConversation(countTurn) {
  if (!S.conv) {
    S.conv = { id: uuid(), turns: 0, timer: null };
    countTurn = true;
  }
  if (countTurn) S.conv.turns++;
  clearTimeout(S.conv.timer);
  S.conv.timer = setTimeout(quietTimeout, secs(settings().quiet_end_seconds, 15) * 1000);
  return S.conv;
}

function quietTimeout() {
  // While the phone is listening, or showing the big Yes / No for a question
  // it just heard, the conversation is still going.
  if ((S.wait && S.wait.listening) || S.screenName === "question") {
    if (S.conv) bumpConversation(false);
    return;
  }
  endConversation();
}

function endConversation() {
  const conv = S.conv;
  if (!conv) return;
  clearTimeout(conv.timer);
  S.conv = null;
  log("conv_end", { conv_id: conv.id, turns: conv.turns });
  S.offerAgain = false;
  const hadChoice = !!S.choice;
  S.choice = null;
  // A follow-up screen that a button opened goes back to the start once things go quiet.
  if (S.autoOpened && !S.screenName && !S.edit) goHome();
  else if (hadChoice) renderAll();
  renderNow();
}

/**
 * Close the current waiting window and log how it ended:
 *   answered    listening heard someone
 *   unanswered  listening was on and heard nothing
 *   unknown     listening was off, or the listen call failed
 */
function endWait(outcome) {
  const w = S.wait;
  if (!w) return;
  clearTimeout(w.timer);
  if (w.cap) w.cap.abort();
  S.wait = null;
  log("wait_end", { button_id: w.buttonId, conv_id: w.convId, outcome: outcome || (w.listening ? "unanswered" : "unknown") });
}

/** The waiting window ran its course (as opposed to him moving on to something else). */
function finishWait(w, outcome) {
  if (S.wait !== w) return;
  endWait(outcome);
  S.offerAgain = w.offer && outcome !== "answered";
  if (S.conv) bumpConversation(false); // the quiet countdown starts from here
  renderNow();
  markButtons();
}

/** Start the waiting bar. Called once the phone has completely finished speaking. */
function startWait(w) {
  const ms = secs(settings().wait_seconds, 10) * 1000;
  w.counting = true;
  w.ms = ms;
  if (S.listening && micReady() && navigator.onLine !== false && !S.edit) {
    w.listening = true;
    listenFor(w, ms);
  } else {
    w.timer = setTimeout(() => finishWait(w, "unknown"), ms);
  }
  renderNow();
}

/** Listen during the waiting window, send any speech to the server, act on the answer. */
async function listenFor(w, ms) {
  const deadline = performance.now() + ms;
  for (;;) {
    w.cap = capture({ windowMs: deadline - performance.now(), settleMs: LISTEN_SETTLE_MS, isBusy: isSpeaking });
    const got = await w.cap.result;
    if (S.wait !== w || got.status === "aborted") return; // he moved on
    if (got.status === "error") return finishWait(w, "unknown");
    if (got.status === "silence") return finishWait(w, "unanswered");

    w.thinking = true;
    renderNow();
    let res = null;
    let failed = false;
    try {
      // The audio exists only in this call: it is never stored or logged.
      res = await api("/api/listen", {
        method: "POST",
        body: { wav_b64: wavBase64(got.pcm), button_id: w.listenButtonId, conv_id: w.convId },
        timeout: LISTEN_TIMEOUT_MS
      });
    } catch (e) {
      failed = true;
    }
    got.pcm = null;
    if (S.wait !== w) return;
    w.thinking = false;
    if (failed) return finishWait(w, "unknown");
    if (res && res.heard && res.kind && res.kind !== "none") return onHeard(w, res);
    // Only noise. Keep listening if there is still time on the bar.
    if (deadline - performance.now() < 1200) return finishWait(w, "unanswered");
    renderNow();
  }
}

/** Someone said something. Every question gets Yes / No. */
function onHeard(w, res) {
  const kind = String(res.kind);
  // Admin phones (testing) keep the words so the test can be read back in "My testing".
  // His phone never sends them, and the server drops them from any non-admin phone.
  const words = isAdmin() && typeof res.text === "string" ? res.text.slice(0, 300) : "";
  log("heard", words ? { kind, conv_id: w.convId, button_id: w.buttonId, message: words } : { kind, conv_id: w.convId, button_id: w.buttonId });
  finishWait(w, "answered");
  // Admin tokens get the words back, for testing only.
  if (isAdmin() && typeof res.text === "string" && res.text) showHeardBubble(res.text);
  if (S.edit || (S.screenName && S.screenName !== "bigwords")) return;
  if (S.screenName === "bigwords") closeScreen();

  const named = (Array.isArray(res.buttons) ? res.buttons : []).map(buttonById).filter(Boolean);
  if (kind === "yesno") {
    openBigYesNo({ heard: true, button: named[0] });
  } else if (kind === "choice") {
    if (named.length >= 2) showChoice(named);
    else openBigYesNo({ heard: true, button: named[0] });
  } else if (kind === "who") {
    const tab = tabById(res.tab) || tabById("people");
    if (tab && tab.id !== S.tab) showTab(tab.id, { auto: true });
  } else if (kind === "open") {
    if (res.tab && tabById(res.tab) && res.tab !== S.tab) showTab(res.tab, { auto: true });
  }
  // "reply": someone answered; nothing changes on screen.
}

let heardTimer = null;
function showHeardBubble(text) {
  let node = document.getElementById("heard");
  if (!node) {
    node = h("div", { id: "heard", role: "status", "aria-live": "polite" });
    document.body.append(node);
  }
  node.textContent = "Heard: “" + text.slice(0, 200) + "”";
  node.hidden = false;
  clearTimeout(heardTimer);
  heardTimer = setTimeout(() => { node.hidden = true; node.textContent = ""; }, HEARD_BUBBLE_MS);
}

/** After an "X or Y?" question: only the named buttons, large. The Yes / No bar stays. */
function showChoice(buttons) {
  S.choice = buttons.map((b) => b.id);
  renderAll();
  el.content.scrollTop = 0;
}

function clearChoice() {
  if (!S.choice) return false;
  S.choice = null;
  renderAll();
  return true;
}

// ---- the Listening switch

function micProblem(e) {
  const name = (e && e.name) || "";
  if (name === "NotAllowedError" || name === "SecurityError") return "The microphone was not allowed, so Listening is off. Allow the microphone for this app in the phone's settings, then switch it on again.";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "No microphone was found, so Listening is off.";
  if (name === "NotSupportedError") return "This browser cannot use the microphone here, so Listening is off.";
  return "The microphone could not be started, so Listening is off.";
}

/** Must be called from a tap when switching on: the phone asks for the microphone here. */
async function setListening(on) {
  if (!on) {
    S.listening = false;
    if (S.wait && S.wait.listening) endWait();
    stopMic();
    kvSet("listening", false).catch(() => {});
    if (S.started) { renderTop(); renderNow(); markButtons(); }
    return true;
  }
  try {
    await startMic();
  } catch (e) {
    S.listening = false;
    stopMic();
    kvSet("listening", false).catch(() => {});
    if (S.started) renderTop();
    toast(micProblem(e), 7000);
    return false;
  }
  S.listening = true;
  kvSet("listening", true).catch(() => {});
  if (S.started) renderTop();
  return true;
}

/** Listening is remembered as on but the mic is not open (fresh start, or the phone took it back). */
function reviveMic() {
  if (S.listening && !micReady()) setListening(true);
}

function sayButton(b, how) {
  endWait();
  const conv = bumpConversation(how === "tap");
  if (how === "tap") {
    log("tap", { button_id: b.id, tab: b.tab, slot: b.slot, mode: mode(), conv_id: conv.id });
  } else {
    log("say_again", { button_id: b.id, conv_id: conv.id });
  }
  S.now = { kind: "button", id: b.id, text: b.say || b.label || "", button: b };
  S.offerAgain = false;
  S.lastButtonId = b.id;
  // lockId: the button that is locked while waiting. offer: "Say it again" afterwards.
  const w = S.wait = {
    buttonId: b.id, lockId: b.id, listenButtonId: b.id, convId: conv.id, now: S.now, startedAt: Date.now(),
    timer: null, cap: null, counting: false, listening: false, thinking: false, ms: 0, offer: true
  };
  renderNow();
  markButtons();

  speak({ audio: b.audio, text: b.say || b.label }).then((spokenHow) => {
    S.lastSpoke = spokenHow; // "audio" | "tts" | "none" | "stopped" (handy when testing)
    // Start the waiting bar (and the listening) once the phrase has finished.
    if (S.wait === w) startWait(w);
  });

  if (how === "tap" && b.opens && b.opens !== S.tab && tabById(b.opens)) {
    setTimeout(() => {
      if (!S.edit && !S.screenName) showTab(b.opens, { auto: true });
    }, 350);
  }
}

function tapButton(b) {
  touched();
  if (S.edit) return openEditor(ctx, b);
  reviveMic();
  if (S.wait && S.wait.lockId === b.id) {
    if (!repeatGetsSpoken(b)) return;
    return sayButton(b, "again");
  }
  sayButton(b, "tap");
}

function sayYesNo(which) {
  touched();
  if (S.edit) return;
  reviveMic();
  endWait();
  const conv = bumpConversation(true);
  log(which, { conv_id: conv.id, mode: mode() });
  const word = which === "yes" ? "Yes" : "No";
  S.now = { kind: which, text: word };
  S.offerAgain = false;
  // With Listening on, Yes and No also open a listening window (nothing is
  // locked), so a conversation can keep going back and forth.
  const w = S.listening ? {
    buttonId: which, lockId: null, listenButtonId: S.lastButtonId, convId: conv.id, now: S.now,
    timer: null, cap: null, counting: false, listening: false, thinking: false, ms: 0, offer: false
  } : null;
  S.wait = w;
  renderNow();
  markButtons();
  speak({ audio: which === "yes" ? settings().yes_audio : settings().no_audio, text: word }).then(() => {
    if (w && S.wait === w) startWait(w);
  });
}

function sayNowAgain() {
  touched();
  const now = S.now;
  if (!now) return;
  if (now.kind === "yes" || now.kind === "no") return sayYesNo(now.kind);
  const b = buttonById(now.id) || now.button;
  if (S.wait && S.wait.lockId === b.id && !repeatGetsSpoken(b)) return;
  sayButton(b, "again");
}

// Repeating is often how he says "I mean it", so a repeat during the wait is
// spoken again. Only fast mashing (taps under 1.5 s apart) is held back.
// Every repeat is still logged as a sign of urgency.
const MASH_MS = 1500;
function repeatGetsSpoken(b) {
  const w = S.wait;
  log("repeat", { button_id: b.id, conv_id: w.convId });
  bumpConversation(false);
  const now = Date.now();
  const mashing = now - (w.lastTapAt || w.startedAt || 0) < MASH_MS;
  w.lastTapAt = now;
  if (mashing) nudgeLocked(b.id);
  return !mashing;
}

function nudgeLocked(id) {
  for (const node of document.querySelectorAll(`[data-id="${CSS.escape(id)}"], #nowbar`)) {
    node.classList.remove("nudge");
    void node.offsetWidth; // restart the animation
    node.classList.add("nudge");
  }
}

// ---------------------------------------------------------------- navigation

function showTab(id, { auto = false, nav = false, back = false } = {}) {
  const tab = tabById(id);
  if (!tab) return;
  S.choice = null;
  if (nav) S.stack = [];
  else if (!back && S.tab && S.tab !== id) S.stack.push(S.tab);
  const changed = S.tab !== id;
  S.tab = id;
  S.autoOpened = auto;
  if (changed) log("tab_open", { tab: id });
  renderAll();
  el.content.scrollTop = 0;
}

function goBack() {
  touched();
  if (clearChoice()) return;
  let prev = S.stack.pop();
  while (prev && !tabById(prev)) prev = S.stack.pop();
  if (prev) showTab(prev, { back: true });
  else goHome();
}

function goHome() {
  const home = homeTab();
  if (home) showTab(home.id, { nav: true });
}

// ---------------------------------------------------------------- rendering

function renderAll() {
  if (!board()) return;
  if (!tabById(S.tab)) {
    const home = homeTab();
    S.tab = home ? home.id : null;
    S.stack = [];
    S.autoOpened = false;
  }
  renderBanner();
  renderTop();
  renderContent();
  renderCore();
  renderNow();
  renderTabs();
}

/** Quick words (Stop, More, All done, Don't like): a fixed row above Yes/No on every screen. */
function renderCore() {
  const list = buttonsOf("core").slice().sort((a, b) => a.slot - b.slot).slice(0, 4);
  el.corebar.hidden = !list.length;
  el.corebar.replaceChildren(...list.map((b) => card(b, "core")));
}

function renderBanner() {
  clear(el.banner);
  el.banner.className = "";
  if (S.edit) {
    el.banner.classList.add("edit");
    el.banner.append(
      icon("pencil", 18),
      h("span", { class: "grow" }, "Editing · tap a button to change it"),
      h("button", { type: "button", class: "pill", onclick: () => setEdit(false) }, "Done")
    );
    el.banner.hidden = false;
  } else if (teachOn()) {
    el.banner.classList.add("teach");
    el.banner.append(
      icon("teach", 20),
      h("span", { class: "grow" }, "Teach mode is ON · taps count as showing him"),
      h("button", { type: "button", class: "pill", id: "teach-off", "aria-label": "Turn Teach mode off", onclick: () => setTeach(false) }, "Turn off")
    );
    el.banner.hidden = false;
  } else {
    el.banner.hidden = true;
  }
}

function renderTop() {
  clear(el.top);
  const tab = tabById(S.tab);
  if (!tab) return;
  const choosing = !!S.choice && !S.edit;
  const canBack = choosing || S.stack.length > 0 || !tab.in_nav;
  const left = h("div", { class: "top-left" });
  if (canBack) {
    left.append(h("button", { type: "button", class: "round", id: "back", "aria-label": "Back", onclick: goBack }, icon("back", 20, 2.4)));
  }
  // Long-press area for the people around him (Teach mode, practice ...).
  const profile = h("button", {
    type: "button", class: "profile", id: "profile",
    "aria-label": `${tab.name}. Hold for 2 seconds for helper options`
  }, h("span", { class: "avatar" }, icon(tab.icon || "person", 20)), h("span", { class: "title" }, choosing ? "Which one?" : tab.name));
  onLongPress(profile, PROFILE_HOLD_MS, openMenu);
  left.append(profile);
  el.top.append(left);

  // Always visible while the microphone may be used.
  const pill = S.listening ? h("span", {
    class: "listen-pill" + (isAdmin() ? " compact" : ""), id: "listen-pill", role: "status", "aria-label": "Listening is on"
  }, icon("mic", 14), h("span", null, "Listening on")) : null;

  if (!isAdmin()) {
    if (pill) el.top.append(h("div", { class: "top-right" }, pill));
  } else {
    el.top.append(h("div", { class: "top-right" },
      pill,
      h("button", {
        type: "button", class: "chip" + (S.edit ? " on" : ""), id: "edit-toggle",
        "aria-pressed": S.edit ? "true" : "false", onclick: () => setEdit(!S.edit)
      }, icon("pencil", 14), S.edit ? "Done" : "Edit"),
      h("button", { type: "button", class: "chip", id: "stats-open", onclick: () => openStats(ctx) }, icon("chart", 14), "His week")
    ));
  }
}

function card(b, variant) {
  const btn = h("button", {
    type: "button", class: "card " + variant, "data-id": b.id,
    "aria-label": b.say || b.label || "Button",
    onclick: () => tapButton(b)
  }, photo(b), h("span", { class: "lbl" }, b.label || ""));
  if (S.edit) btn.append(h("span", { class: "badge", "aria-hidden": "true" }, icon("pencil", 14)));
  return btn;
}

/** Buttons in slot order. Small gaps in the slot numbers stay as empty cells so nothing shifts. */
function cellsFor(buttons) {
  const slots = buttons.map((b) => b.slot);
  const whole = slots.every((s) => Number.isInteger(s) && s >= 0) && new Set(slots).size === slots.length;
  const max = slots.length ? Math.max(...slots) : -1;
  if (!whole || max >= buttons.length + 6) return buttons.slice();
  const cells = new Array(max + 1).fill(null);
  for (const b of buttons) cells[b.slot] = b;
  return cells;
}

function nextFreeSlot(tabId) {
  const used = new Set(buttonsOf(tabId).map((b) => b.slot));
  let s = 0;
  while (used.has(s)) s++;
  return s;
}

function addCell(tabId, slot, kind) {
  return h("button", {
    type: "button", class: "card add", "aria-label": "Add a button here",
    onclick: () => openEditor(ctx, null, { tab: tabId, slot, kind })
  }, h("span", { class: "ph empty" }, icon("plus", 36)), h("span", { class: "lbl" }, "Add a button"));
}

function renderContent() {
  clear(el.content);
  const tab = tabById(S.tab);
  if (!tab) return;
  const home = homeTab();
  const onHome = !!home && tab.id === home.id;

  if (onHome && !S.edit) {
    const ids = store.forYou[String(new Date().getHours())] || [];
    const picks = (Array.isArray(ids) ? ids : []).map(buttonById).filter(Boolean).slice(0, 4);
    if (picks.length) {
      el.content.append(
        h("div", { class: "section-title" }, "For you right now"),
        h("div", { class: "foryou scroller", id: "foryou" }, picks.map((b) => card(b, "mini")))
      );
    }
  }

  if (S.choice && !S.edit) {
    const picks = S.choice.map(buttonById).filter(Boolean);
    el.content.replaceChildren(h("div", { class: "grid cols2 choice-grid", id: "choice" }, picks.map((b) => card(b, "big"))));
    markButtons();
    return;
  }

  const buttons = buttonsOf(tab.id);
  if (isBodyTab(tab)) {
    renderBody(tab, buttons);
  } else {
    const grid = h("div", { class: "grid " + (onHome ? "cols3" : "cols2"), id: "grid" });
    for (const [slot, b] of cellsFor(buttons).entries()) {
      if (b) grid.append(card(b, onHome ? "small" : "big"));
      else if (S.edit) grid.append(addCell(tab.id, slot));
      else grid.append(h("div", { class: "hole", "aria-hidden": "true" }));
    }
    if (S.edit) grid.append(addCell(tab.id, nextFreeSlot(tab.id)));
    el.content.append(grid);
    if (!buttons.length && !S.edit) {
      el.content.append(h("p", { class: "empty-note" }, isAdmin() ? "Nothing here yet. Tap Edit to add a button." : "Nothing here yet."));
    }
  }
  markButtons();
}

// The drawn figure and its tap zones (260 x 470 drawing units, from the approved mockup).
const BODY_ZONES = [
  ["bp_head", 98, 12, 64, 64, "50%"],
  ["bp_throat", 112, 76, 36, 24, "8px"],
  ["bp_chest", 80, 100, 100, 80, "10px"],
  ["bp_stomach", 86, 180, 88, 92, "10px"],
  ["bp_arm", 40, 102, 36, 146, "10px"],
  ["bp_arm", 184, 102, 36, 146, "10px"],
  ["bp_hand", 22, 246, 32, 32, "50%"],
  ["bp_hand", 206, 246, 32, 32, "50%"],
  ["bp_leg", 92, 274, 36, 166, "8px"],
  ["bp_leg", 132, 274, 36, 166, "8px"],
  ["bp_foot", 86, 440, 44, 26, "12px"],
  ["bp_foot", 130, 440, 44, 26, "12px"]
];
const BODY_W = 260, BODY_H = 470;

function bodyFigure() {
  const svg = svgEl("svg", { viewBox: `0 0 ${BODY_W} ${BODY_H}`, "aria-hidden": "true", class: "figure-svg" });
  const shapes = [
    ["path", { d: "M44 104 L76 100 L66 250 L42 250 Z", fill: "#3B6EA5" }],
    ["path", { d: "M216 104 L184 100 L194 250 L218 250 Z", fill: "#3B6EA5" }],
    ["circle", { cx: 38, cy: 262, r: 14, fill: "#B9825F" }],
    ["circle", { cx: 222, cy: 262, r: 14, fill: "#B9825F" }],
    ["rect", { x: 118, y: 72, width: 24, height: 28, rx: 6, fill: "#B9825F" }],
    ["path", { d: "M72 100 Q130 88 188 100 L176 272 L84 272 Z", fill: "#4A80B8" }],
    ["path", { d: "M92 272 L128 272 L126 440 L94 440 Z", fill: "#2F3A4A" }],
    ["path", { d: "M132 272 L168 272 L166 440 L134 440 Z", fill: "#2F3A4A" }],
    ["ellipse", { cx: 108, cy: 452, rx: 22, ry: 11, fill: "#1B1B1B" }],
    ["ellipse", { cx: 152, cy: 452, rx: 22, ry: 11, fill: "#1B1B1B" }],
    ["circle", { cx: 130, cy: 44, r: 32, fill: "#B9825F" }],
    ["path", { d: "M98 40 Q100 8 130 10 Q160 8 162 40 Q150 22 130 24 Q110 22 98 40 Z", fill: "#2B1D14" }],
    ["circle", { cx: 119, cy: 46, r: 3, fill: "#2B1D14" }],
    ["circle", { cx: 141, cy: 46, r: 3, fill: "#2B1D14" }],
    ["path", { d: "M121 60 Q130 66 139 60", fill: "none", stroke: "#2B1D14", "stroke-width": 2.5, "stroke-linecap": "round" }]
  ];
  for (const [tag, attrs] of shapes) svg.append(svgEl(tag, attrs));
  return svg;
}

function renderBody(tab, buttons) {
  const byId = new Map(buttons.map((b) => [b.id, b]));
  const onFigure = new Set();
  const figure = h("div", { class: "figure", id: "figure" }, bodyFigure());
  for (const [id, x, y, w, hgt, radius] of BODY_ZONES) {
    const b = byId.get(id);
    if (!b) continue;
    onFigure.add(id);
    figure.append(h("button", {
      type: "button", class: "zone", "data-id": b.id, "aria-label": b.say || b.label || id,
      style: {
        left: (x / BODY_W) * 100 + "%", top: (y / BODY_H) * 100 + "%",
        width: (w / BODY_W) * 100 + "%", height: (hgt / BODY_H) * 100 + "%",
        borderRadius: radius
      },
      onclick: () => tapButton(b)
    }));
  }
  el.content.append(figure);

  // Back, tooth, ear (and anything else on this tab) sit under the figure.
  const extras = buttons.filter((b) => !onFigure.has(b.id));
  const row = h("div", { class: "extras", id: "extras" });
  for (const b of extras) {
    row.append(h("button", {
      type: "button", class: "extra", "data-id": b.id, "aria-label": b.say || b.label || b.id,
      onclick: () => tapButton(b)
    }, b.img ? photo(b, "tiny") : null, h("span", null, b.label || "")));
  }
  if (S.edit) {
    row.append(h("button", {
      type: "button", class: "extra add", "aria-label": "Add a button here",
      onclick: () => openEditor(ctx, null, { tab: tab.id, slot: nextFreeSlot(tab.id), kind: "bodypart" })
    }, icon("plus", 18), h("span", null, "Add")));
  }
  if (extras.length || S.edit) el.content.append(row);
}

/** Dim the locked button and ring the one being said. No re-render, so nothing jumps. */
function markButtons() {
  const lockedId = S.wait ? S.wait.lockId : null;
  const nowId = S.now && S.now.kind === "button" ? S.now.id : null;
  for (const node of document.querySelectorAll("#content [data-id]")) {
    const id = node.getAttribute("data-id");
    node.classList.toggle("locked", id === lockedId);
    node.classList.toggle("current", id === nowId);
    if (id === lockedId) node.setAttribute("aria-disabled", "true");
    else node.removeAttribute("aria-disabled");
  }
}

function renderNow() {
  clear(el.nowbar);
  el.nowbar.className = "";
  const now = S.now;
  if (!now) {
    el.nowbar.append(h("div", { class: "now-main idle" },
      h("span", { class: "now-thumb tint" }, icon("chat", 26)),
      h("span", { class: "now-text" },
        h("span", { class: "now-words" }, "Tap a button to talk"),
        h("span", { class: "now-sub" }, "Now saying"))
    ));
    return;
  }
  const waiting = !!S.wait && S.wait.now === now;
  let thumb;
  if (now.kind === "yes") thumb = h("span", { class: "now-thumb yes" }, icon("check", 26, 3));
  else if (now.kind === "no") thumb = h("span", { class: "now-thumb no" }, icon("cross", 26, 3));
  else thumb = photo(buttonById(now.id) || now.button, "now-thumb" + (waiting && S.wait.lockId ? " dim" : ""));

  const text = h("span", { class: "now-text" }, h("span", { class: "now-words" }, now.text));
  if (waiting) {
    const fill = h("span", { class: "wait-fill" });
    if (S.wait.counting) {
      fill.style.animationDuration = S.wait.ms + "ms";
      fill.classList.add("run");
    }
    text.append(h("span", { class: "wait-track", "aria-hidden": "true" }, fill),
      h("span", { class: "now-sub", id: "wait-sub" }, !S.wait.listening ? "Waiting for an answer"
        : (S.wait.thinking ? "Working out what was said…" : "Listening for an answer")));
    el.nowbar.classList.add("waiting");
    if (S.wait.listening) el.nowbar.classList.add("listening");
  } else {
    text.append(h("span", { class: "now-sub" }, "Now saying · hold for big words"));
  }

  const main = h("button", {
    type: "button", class: "now-main", id: "now-main",
    "aria-label": `${now.text}. Tap to say it again, hold to show the words big`,
    onclick: sayNowAgain
  }, thumb, text);
  onLongPress(main, NOW_HOLD_MS, () => openBigWords(now));
  el.nowbar.append(main);

  const offer = S.offerAgain && now.kind === "button";
  el.nowbar.append(h("button", {
    type: "button", class: "again" + (offer ? " offer" : ""), id: "say-again",
    "aria-label": "Say it again", onclick: sayNowAgain
  }, icon("again", 20, 2.4), offer ? h("span", null, "Say it again") : null));
}

function renderTabs() {
  clear(el.tabs);
  const tabs = navTabs();
  el.tabs.style.gridTemplateColumns = `repeat(${Math.max(1, tabs.length)}, minmax(0, 1fr))`;
  for (const t of tabs) {
    const on = t.id === S.tab;
    el.tabs.append(h("button", {
      type: "button", class: "tab" + (on ? " on" : ""), "data-tab": t.id,
      "aria-label": t.name, "aria-current": on ? "page" : null,
      onclick: () => { touched(); showTab(t.id, { nav: true }); }
    }, icon(t.icon, 26), h("span", null, t.name)));
  }
}

// ---------------------------------------------------------------- big words, big yes/no, helper menu

function openBigWords(now) {
  touched();
  const b = now.kind === "button" ? (buttonById(now.id) || now.button) : null;
  const node = h("button", {
    type: "button", class: "bigwords", id: "bigwords", "aria-label": now.text + ". Tap to close",
    onclick: closeScreen
  },
  b && b.img ? photo(b, "bigphoto") : null,
  h("span", { class: "bigtext" }, now.text),
  h("span", { class: "bighint" }, "Tap anywhere to go back"));
  openScreen("bigwords", node);
}

/**
 * Yes and No fill the screen. Opened from the helper menu, or by itself when a
 * question was heard ({heard: true, button?}); then it shows the button that
 * was named and goes back on its own after a while.
 */
function openBigYesNo({ heard = false, button = null } = {}) {
  let timer = null;
  const answer = (which) => { closeScreen(); sayYesNo(which); };
  const fill = h("span", { class: "q-fill" });
  fill.style.animationDuration = HEARD_YESNO_MS + "ms";
  const node = h("div", { class: "question" + (heard ? " heard" : ""), id: "question" },
    heard ? h("div", { class: "q-head" },
      h("span", { class: "q-pill" }, icon("mic", 14), "Heard a question"),
      h("span", { class: "q-track", "aria-hidden": "true" }, fill)) : null,
    button ? h("div", { class: "q-about", id: "question-about" }, photo(button, "q-photo"), h("span", { class: "q-label" }, button.label || "")) : null,
    h("button", { type: "button", class: "yn yes huge", id: "question-yes", "aria-label": "Yes", onclick: () => answer("yes") }, icon("check", button ? 80 : 120, 2.6), "Yes"),
    h("button", { type: "button", class: "yn no huge", id: "question-no", "aria-label": "No", onclick: () => answer("no") }, icon("cross", button ? 74 : 110, 2.6), "No"),
    h("button", { type: "button", class: "backpill", id: "question-back", onclick: closeScreen }, icon("grid", 18), "Back to buttons")
  );
  openScreen("question", node, () => clearTimeout(timer));
  if (heard) timer = setTimeout(() => { if (S.screenName === "question") closeScreen(); }, HEARD_YESNO_MS);
}

function setTeach(on) {
  clearTimeout(S.teachTimer);
  if (on) {
    S.teachUntil = Date.now() + TEACH_MS;
    S.teachTimer = setTimeout(() => setTeach(false), TEACH_MS);
  } else {
    S.teachUntil = 0;
  }
  renderBanner();
}

function setEdit(on) {
  S.edit = !!on && isAdmin();
  if (S.edit) {
    S.choice = null;
    stopSpeaking();
    endWait();
  }
  renderAll();
}

async function openMenu() {
  touched();
  const waitingToSend = await queueLength();
  const row = (iconName, label, sub, onclick, extra = {}) => h("button", { type: "button", class: "menu-row", onclick, ...extra },
    h("span", { class: "menu-icon" }, icon(iconName, 22)),
    h("span", { class: "menu-text" }, h("span", { class: "menu-label" }, label), sub ? h("span", { class: "menu-sub" }, sub) : null));
  const rows = [
    row("teach", teachOn() ? "Turn Teach mode off" : "Teach mode",
      teachOn() ? "It is on now." : "For showing him: your taps are logged as shown, not as his. Turns itself off after 10 minutes.",
      () => { closeScreen(); setTeach(!teachOn()); }, { id: "menu-teach" }),
    row("mic", S.listening ? "Turn Listening off" : "Listening",
      S.listening ? "It is on now: the phone listens for an answer after it speaks."
        : "After the phone speaks it listens for an answer and shows Yes / No for a question. Sound goes to the home server to be understood and is not kept.",
      () => { closeScreen(); setListening(!S.listening).then((ok) => { if (ok) toast(S.listening ? "Listening is on." : "Listening is off."); }); },
      { id: "menu-listen", "aria-pressed": S.listening ? "true" : "false" }),
    row("speaker", "His voice", "Hear the voices and pick the one he speaks with.",
      () => { closeScreen(); openVoicePick(false); }, { id: "menu-voice" }),
    row("star", "Find it", "Practice together: the phone says a button, he finds it.",
      () => { closeScreen(); openPractice(ctx); }, { id: "menu-practice" }),
    row("check", "Big Yes / No", "Fills the screen with Yes and No for a question.",
      () => { closeScreen(); openBigYesNo(); }, { id: "menu-yesno" })
  ];
  if (isAdmin()) {
    rows.push(
      row("pencil", S.edit ? "Stop editing" : "Edit the board", "Change photos, words and spots.", () => { closeScreen(); setEdit(!S.edit); }),
      row("chart", "His week", "Numbers, notes, voice and pairing links.", () => { closeScreen(); openStats(ctx); })
    );
  }
  rows.push(row("again", "Check for new buttons", "Normally happens on its own every 5 minutes.", async () => {
    closeScreen();
    const res = await refreshAndRender();
    toast(res && res.error ? "Could not reach the server. Using the saved buttons." : "Up to date.");
  }, { id: "menu-refresh" }));

  const node = h("div", { class: "sheet-wrap", onclick: (e) => { if (e.target === node) closeScreen(); } },
    h("div", { class: "sheet", role: "dialog", "aria-label": "Helper options" },
      h("div", { class: "sheet-head" },
        h("span", { class: "sheet-title" }, "Helper options"),
        h("button", { type: "button", class: "round", "aria-label": "Close", id: "menu-close", onclick: closeScreen }, icon("cross", 20, 2.4))),
      rows,
      h("p", { class: "fineprint" },
        `Version ${APP_VERSION} · ${S.name || (S.role || "not checked in yet")} · ` +
        (waitingToSend ? `${waitingToSend} waiting to send` : "everything sent"))
    ));
  openScreen("menu", node);
}

// ---------------------------------------------------------------- his voice

// First start on his phone (and later from the helper menu): he hears each voice
// and picks the one he wants to speak with. Only men's standard voices are offered.
async function openVoicePick(firstRun) {
  let data;
  try { data = await api("/api/voice-pick", { timeout: 60000 }); }
  catch (e) { if (!firstRun) toast("Could not reach the server for the voices."); return; }
  const voices = (data && data.voices) || [];
  if (!voices.length) return;
  let chosen = data.current || "";
  const cards = voices.map((v) => {
    const c = h("button", {
      type: "button", class: "voice-card" + (v.voice_id === chosen ? " on" : ""), "aria-label": v.name,
      onclick: () => {
        touched();
        chosen = v.voice_id;
        cards.forEach((x) => x.classList.toggle("on", x === c));
        go.disabled = false;
        speak({ audio: v.sample || "", text: "Hi! This is my voice.", direct: true });
      }
    }, h("span", { class: "voice-icon" }, icon("speaker", 44)), h("span", { class: "voice-name" }, v.name));
    return c;
  });
  const go = h("button", { type: "button", class: "primary voice-go", disabled: !chosen, onclick: async () => {
    stopSpeaking();
    const pick = voices.find((v) => v.voice_id === chosen);
    if (!pick) return;
    log("voice_pick", { voice: pick.name });
    await kvSet("voice_picked", true);
    if (pick.voice_id === data.current) { closeScreen(); return toast("Voice: " + pick.name); }
    showLoading("Making the buttons in " + pick.name + "'s voice. About a minute…");
    try { await api("/api/voice-pick", { method: "POST", body: { voice_id: pick.voice_id }, timeout: 180000 }); }
    catch (e) { /* still finishing on the server; the next refresh brings it */ }
    await refreshAndRender();
    closeScreen();
    el.app.hidden = false;
    toast("Voice: " + pick.name);
  } }, icon("check", 28, 3), "This one");
  const later = h("button", { type: "button", class: "soft slim", onclick: async () => {
    stopSpeaking(); await kvSet("voice_picked", true); closeScreen();
  } }, firstRun ? "Later" : "Close");
  openScreen("voice", h("div", { class: "setup voice-pick" },
    h("h1", null, "Pick your voice"),
    h("p", null, "Tap each one to hear it, then tap This one."),
    h("div", { class: "voice-grid" }, cards),
    go, later));
}

// ---------------------------------------------------------------- setup / pairing

function tokenFromText(text) {
  const m = /[#&?]pair=([^&\s#]+)/.exec(text || "");
  if (m) { try { return decodeURIComponent(m[1]); } catch (e) { return m[1]; } }
  return "";
}

function showSetup(message) {
  el.app.hidden = true;
  const input = h("input", {
    type: "text", id: "pair-input", class: "field", autocomplete: "off", autocapitalize: "off", spellcheck: "false",
    placeholder: "Paste the pairing link here", "aria-label": "Pairing link"
  });
  const submit = async () => {
    const raw = input.value.trim();
    const token = tokenFromText(raw) || (/^[\w.~-]{8,}$/.test(raw) ? raw : "");
    if (!token) return toast("That does not look like a pairing link.");
    await savePairing(token);
    location.reload();
  };
  openScreen("setup", h("div", { class: "setup" },
    h("img", { src: "icons/icon-192.png", alt: "", width: 96, height: 96, class: "setup-icon" }),
    h("h1", null, "Not set up yet"),
    h("p", { id: "setup-msg" }, message || "This phone has not been paired. Ask for a pairing link, then open it in this app or paste it below."),
    h("button", {
      type: "button", class: "primary", id: "pair-paste", onclick: async () => {
        try { input.value = (await navigator.clipboard.readText()) || ""; } catch (e) { return toast("Could not paste. Hold the box below and tap Paste."); }
        submit();
      }
    }, "Paste link"),
    input,
    h("button", { type: "button", class: "soft", id: "pair-go", onclick: submit }, "Pair this phone"),
    h("p", { class: "fineprint" }, "Version " + APP_VERSION)
  ));
}

function showInstall(link) {
  el.app.hidden = true;
  const copy = h("button", {
    type: "button", class: "primary", id: "install-copy", onclick: async () => {
      try { await navigator.clipboard.writeText(link); copy.textContent = "Copied ✓"; } catch (e) { toast("Could not copy. Try again."); }
    }
  }, "1. Copy link");
  openScreen("setup", h("div", { class: "setup" },
    h("img", { src: "icons/icon-192.png", alt: "", width: 96, height: 96, class: "setup-icon" }),
    h("h1", null, "Install Talk Buttons"),
    copy,
    h("p", null, "2. Tap the Share button below, then Add to Home Screen."),
    h("p", null, "3. Open Talk Buttons from the Home Screen and tap Paste link."),
    h("p", { class: "fineprint" }, "Version " + APP_VERSION)
  ));
}

function showLoading(message, retry) {
  el.app.hidden = true;
  openScreen("loading", h("div", { class: "setup" },
    h("img", { src: "icons/icon-192.png", alt: "", width: 96, height: 96, class: "setup-icon" }),
    h("h1", null, "Getting the buttons"),
    h("p", { id: "loading-msg" }, message),
    retry ? h("button", { type: "button", class: "primary", onclick: retry }, "Try again") : null
  ));
}

async function savePairing(token) {
  await kvSet("token", token);
  await kvDel("role");
  await kvDel("name");
  try { localStorage.setItem("tb-token", token); } catch (e) { /* private mode */ }
}

async function readPairing() {
  const fromHash = tokenFromText(location.hash);
  if (fromHash) {
    await savePairing(fromHash);
    // Take the token out of the address bar and history.
    history.replaceState(null, "", location.pathname + location.search);
    return fromHash;
  }
  let token = await kvGet("token").catch(() => null);
  if (!token) {
    try { token = localStorage.getItem("tb-token"); } catch (e) { /* ignore */ }
    if (token) kvSet("token", token).catch(() => {});
  }
  return token || null;
}

async function checkIn() {
  try {
    const res = await api("/api/ping");
    const role = res && res.role === "admin" ? "admin" : "device";
    const changed = role !== S.role || (res.name || "") !== S.name;
    S.role = role;
    S.name = (res && res.name) || "";
    await kvSet("role", role);
    await kvSet("name", S.name);
    if (changed && S.started) {
      if (!isAdmin()) S.edit = false;
      renderAll();
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, status: e instanceof ApiError ? e.status : 0 };
  }
}

// ---------------------------------------------------------------- start-up and upkeep

function startUI() {
  if (S.started || !board()) return;
  S.started = true;
  if (S.screenName === "loading" || S.screenName === "setup") closeScreen();
  el.app.hidden = false;
  const home = homeTab();
  S.tab = home ? home.id : null;
  renderAll();
}

async function refreshAndRender() {
  const res = await refreshBoard();
  if (!S.started) startUI();
  else if (res.changed) renderAll(); // the board sits under any open overlay, so this never disturbs one
  return res;
}

function isIdle() {
  if (S.screenName || S.edit || S.wait || S.conv || teachOn() || isSpeaking()) return false;
  return document.hidden || Date.now() - S.lastTouch > 60000;
}

function installGuards() {
  // No double-tap zoom, pinch zoom, callouts or text selection on his screen.
  document.addEventListener("dblclick", (e) => e.preventDefault());
  for (const type of ["gesturestart", "gesturechange", "gestureend"]) {
    document.addEventListener(type, (e) => e.preventDefault());
  }
  document.addEventListener("contextmenu", (e) => {
    if (!e.target.closest("input, textarea, .selectable")) e.preventDefault();
  });
  document.addEventListener("touchmove", (e) => {
    if (e.touches && e.touches.length > 1) e.preventDefault();
  }, { passive: false });
  document.addEventListener("pointerdown", touched, { passive: true, capture: true });
}

function installErrorReporting() {
  let sent = 0;
  let last = "";
  const report = (message, stack) => {
    message = String(message || "Unknown error").slice(0, 500);
    if (sent >= 20 || message === last) return; // never flood the server
    sent++;
    last = message;
    logEvent("error", { message, stack: String(stack || "").slice(0, 2000), version: APP_VERSION });
  };
  window.addEventListener("error", (e) => {
    report(e.message || (e.error && e.error.message), (e.error && e.error.stack) || `${e.filename || ""}:${e.lineno || 0}:${e.colno || 0}`);
  });
  window.addEventListener("unhandledrejection", (e) => {
    const r = e.reason;
    report((r && r.message) || r, r && r.stack);
  });
}

async function installServiceWorker() {
  if (!("serviceWorker" in navigator)) return;
  try {
    const hadController = !!navigator.serviceWorker.controller;
    const reg = await navigator.serviceWorker.register("./sw.js", { updateViaCache: "none" });
    let reloading = false;
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      // A new version took over. The very first install does not need a reload.
      if (!hadController || reloading) return;
      reloading = true;
      location.reload();
    });
    const check = () => reg.update().catch(() => {});
    setInterval(check, 30 * 60 * 1000);
    document.addEventListener("visibilitychange", () => { if (!document.hidden) check(); });
    // A new version waits until nobody is using the app, then takes over.
    setInterval(() => {
      if (reg.waiting && isIdle()) reg.waiting.postMessage("SKIP_WAITING");
    }, 15000);
  } catch (e) {
    console.warn("service worker not registered", e);
  }
}

async function boot() {
  installErrorReporting();
  installGuards();
  setupAudio();
  installServiceWorker();
  el.yes.addEventListener("click", () => sayYesNo("yes"));
  el.no.addEventListener("click", () => sayYesNo("no"));

  // A pairing link opened while the app is already showing only changes the hash.
  window.addEventListener("hashchange", async () => {
    const token = tokenFromText(location.hash);
    if (!token) return;
    await savePairing(token);
    history.replaceState(null, "", location.pathname + location.search);
    location.reload();
  });

  // iPhone: a pairing link opened in Safari (e.g. from a QR code) must reach the
  // Home Screen app, which has its own storage. Offer to copy it, then install.
  const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent);
  const standalone = navigator.standalone === true || (window.matchMedia && matchMedia("(display-mode: standalone)").matches);
  const hashToken = tokenFromText(location.hash);
  if (isIOS && !standalone && hashToken) {
    const link = location.href;
    await savePairing(hashToken);
    history.replaceState(null, "", location.pathname + location.search);
    return showInstall(link);
  }

  S.token = await readPairing();
  if (!S.token) return showSetup();
  setToken(S.token);
  S.role = (await kvGet("role").catch(() => null)) || null;
  S.name = (await kvGet("name").catch(() => "")) || "";

  S.listening = (await kvGet("listening").catch(() => false)) === true;
  if (S.listening) {
    // Remembered as on: open the microphone at the first touch (browsers want a touch first).
    const wake = () => {
      window.removeEventListener("touchend", wake, true);
      window.removeEventListener("click", wake, true);
      reviveMic();
    };
    window.addEventListener("touchend", wake, true);
    window.addEventListener("click", wake, true);
  }

  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});

  await loadCachedBoard().catch((e) => console.warn("no saved board", e));
  startUI();
  logEvent("app_open", { version: APP_VERSION });
  startEventLoop();

  const firstLoad = async () => {
    if (!S.started) showLoading("One moment…");
    const ping = await checkIn();
    if (!ping.ok && (ping.status === 401 || ping.status === 403) && !board()) {
      return showSetup("That pairing link did not work, or it was switched off. Ask for a new one and paste it below.");
    }
    const res = await refreshAndRender();
    if (!S.started) {
      showLoading(
        res.error && res.error.status === 0
          ? "This phone needs the internet the first time, to fetch the buttons. Server: " + new URL(API_BASE).host
          : "The server did not send the buttons" + (res.error ? ` (${res.error.message}).` : "."),
        firstLoad);
      return;
    }
    if (S.role === "device" && !S.screenName && !(await kvGet("voice_picked").catch(() => false))) openVoicePick(true);
  };
  await firstLoad();

  setInterval(async () => {
    await checkIn(); // also picks up a role change
    await refreshAndRender();
    logEvent("heartbeat", { version: APP_VERSION, queue_len: await queueLength() });
  }, REFRESH_MS);

  let hiddenAt = 0;
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) { hiddenAt = Date.now(); return; }
    if (hiddenAt && Date.now() - hiddenAt > 10 * 60 * 1000) logEvent("app_open", { version: APP_VERSION });
    if (S.role === null) checkIn();
    refreshAndRender();
  });
  window.addEventListener("online", () => { refreshAndRender(); flushEvents(); });

  // The "For you" row follows the clock.
  setInterval(() => {
    const hour = new Date().getHours();
    if (hour !== S.hour) {
      S.hour = hour;
      if (S.started && !S.edit) renderContent();
    }
  }, 60000);
}

// Local testing only: lets tools/smoke_test.mjs look at the app's state.
if (location.hostname === "localhost" || location.hostname === "127.0.0.1") window.__tb = { state: S, store, micInfo };

boot();
