// End-to-end smoke test: starts the mock server, a static file server and a
// headless Chrome/Edge, then drives the real app through the main flows.
//
//   node tools/smoke_test.mjs                 (needs Node 22+, Python 3, Chrome or Edge)
//   CHROME="C:/path/to/chrome.exe" node tools/smoke_test.mjs
//   SHOTS=some/folder node tools/smoke_test.mjs    (also saves screenshots)
//
// Development tool only. Nothing here ships to the phone.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, cpSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MOCK_PORT = 8841, WEB_PORT = 8765, CDP_PORT = 9333;
const API = `http://localhost:${MOCK_PORT}`;
const APP = `http://localhost:${WEB_PORT}/`;
const SHOTS = process.env.SHOTS || "";
const PY = process.env.PYTHON || "python";

const CHROME = [
  process.env.CHROME,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"
].find((p) => p && existsSync(p));
if (!CHROME) { console.error("No Chrome or Edge found. Set CHROME=path"); process.exit(2); }

/** A plain-colour PNG, bigger than 720 px, to test the client-side photo resize. */
function makePng(file, w, h) {
  const row = Buffer.alloc(1 + w * 3);
  for (let x = 0; x < w; x++) { row[1 + x * 3] = 40 + (x % 200); row[2 + x * 3] = 120; row[3 + x * 3] = 160; }
  const raw = Buffer.concat(Array.from({ length: h }, () => row));
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(body) >>> 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  writeFileSync(file, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const procs = [];
const results = [];
let failed = 0;

function check(name, ok, detail = "") {
  results.push({ name, ok });
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

async function until(fn, ms = 8000, step = 100) {
  const end = Date.now() + ms;
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch (e) { /* retry */ }
    if (Date.now() > end) return null;
    await sleep(step);
  }
}

const mock = (p, opt = {}) => fetch(API + p, opt).then((r) => r.json());
const adminPost = (p, body) => mock(p, { method: "POST", headers: { "X-TB-Token": "admin-token", "Content-Type": "application/json" }, body: JSON.stringify(body) });
const events = async (type) => (await mock("/_debug/state")).events.filter((e) => !type || e.type === type);

// ---- minimal Chrome DevTools Protocol client (Node's built-in WebSocket)
class Page {
  static async open(url) {
    const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?${encodeURIComponent("about:blank")}`, { method: "PUT" });
    const info = await res.json();
    const page = new Page();
    page.id = info.id;
    page.ws = new WebSocket(info.webSocketDebuggerUrl);
    page.seq = 0;
    page.pending = new Map();
    page.problems = [];
    await new Promise((ok, bad) => { page.ws.onopen = ok; page.ws.onerror = bad; });
    page.ws.onmessage = (m) => {
      const msg = JSON.parse(m.data);
      if (msg.id && page.pending.has(msg.id)) {
        const { ok, bad } = page.pending.get(msg.id);
        page.pending.delete(msg.id);
        if (msg.error) bad(new Error(msg.error.message)); else ok(msg.result);
      } else if (msg.method === "Runtime.exceptionThrown") {
        const d = msg.params.exceptionDetails;
        page.problems.push("exception: " + ((d.exception && d.exception.description) || d.text));
      } else if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") {
        page.problems.push("console.error: " + msg.params.args.map((a) => a.value || a.description || "").join(" "));
      }
    };
    await page.send("Page.enable");
    await page.send("Runtime.enable");
    await page.send("Network.enable");
    await page.send("DOM.enable");
    await page.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await page.send("Emulation.setTouchEmulationEnabled", { enabled: true });
    if (url) await page.goto(url);
    return page;
  }
  send(method, params = {}) {
    const id = ++this.seq;
    return new Promise((ok, bad) => {
      this.pending.set(id, { ok, bad });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async goto(url) { await this.send("Page.navigate", { url }); await sleep(300); }
  async reload() { await this.send("Page.reload"); await sleep(300); }
  async js(expression) {
    const r = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }
  wait(expression, ms) { return until(() => this.js(expression), ms); }
  click(selector) { return this.js(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return false; e.click(); return true; })()`); }
  async hold(selector, ms) {
    const box = await this.js(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    await this.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [box] });
    await sleep(ms);
    await this.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  }
  async shot(name) {
    if (!SHOTS) return;
    mkdirSync(SHOTS, { recursive: true });
    const r = await this.send("Page.captureScreenshot", { format: "png" });
    writeFileSync(path.join(SHOTS, name + ".png"), Buffer.from(r.data, "base64"));
  }
  async close() { try { this.ws.close(); await fetch(`http://127.0.0.1:${CDP_PORT}/json/close/${this.id}`); } catch (e) { /* ignore */ } }
}

function start(cmd, args, opts = {}) {
  const p = spawn(cmd, args, { stdio: "ignore", ...opts });
  procs.push(p);
  return p;
}

async function main() {
  const profile = mkdtempSync(path.join(tmpdir(), "tb-smoke-"));
  const photoFile = path.join(profile, "test-photo.png");
  makePng(photoFile, 1600, 1200);
  start(PY, [path.join(ROOT, "tools", "mock_server.py"), "--port", String(MOCK_PORT), "--pair-base", APP]);
  // Serve a copy of the app, so the update test can change version.js safely.
  const site = path.join(profile, "site");
  cpSync(ROOT, site, { recursive: true, filter: (src) => !/[\/](tools|\.git|node_modules)([\/]|$)/.test(src) });
  start(PY, ["-m", "http.server", String(WEB_PORT), "--bind", "127.0.0.1", "--directory", site]);
  start(CHROME, ["--headless=new", `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${profile}`,
    "--autoplay-policy=no-user-gesture-required", "--no-first-run", "--no-default-browser-check", "--mute-audio", "about:blank"]);

  check("mock server is up", !!(await until(() => mock("/_debug/state").then((s) => s.board.version), 10000)));
  check("static server is up", !!(await until(() => fetch(APP + "index.html").then((r) => r.ok), 10000)));
  check("browser is up", !!(await until(() => fetch(`http://127.0.0.1:${CDP_PORT}/json/version`).then((r) => r.ok), 15000)));

  // Contract checks against the mock itself.
  const noAuth = await fetch(API + "/api/board");
  check("mock: no token is refused (401)", noAuth.status === 401);
  const bearer = await fetch(API + "/api/board", { headers: { Authorization: "Bearer device-token", "X-TB-Token": "device-token" } });
  check("mock: an Authorization header is refused", bearer.status === 401);
  const devStats = await fetch(API + "/api/stats?days=7", { headers: { "X-TB-Token": "device-token" } });
  check("mock: device token cannot read stats (403)", devStats.status === 403);

  // Short timers so the test does not sit around.
  await adminPost("/api/settings", { wait_seconds: 2, quiet_end_seconds: 4 });

  // ------------------------------------------------------------ not paired
  let page = await Page.open(`${APP}?api=${API}`);
  check("no token: shows the not-set-up screen", !!(await page.wait(`!!document.querySelector('.setup h1') && document.querySelector('.setup h1').textContent.includes('Not set up')`)));
  check("no token: board is hidden", await page.js(`document.getElementById('app').hidden`));
  await page.shot("01-setup");

  // ------------------------------------------------------------ device
  await page.goto(`${APP}?api=${API}#pair=device-token`);
  check("device: board loads (10 home buttons)", !!(await page.wait(`document.querySelectorAll('#grid .card').length === 10`)));
  check("device: pairing token removed from the address bar", await page.js(`location.hash === '' && location.search.includes('api=')`));
  check("device: role stored as device, no admin controls", await page.js(`window.__tb.state.role === 'device' && !document.getElementById('edit-toggle')`));
  check("device: bottom tabs come from in_nav tabs (5)", await page.js(`document.querySelectorAll('#tabs .tab').length === 5`));
  check("device: buttons are in slot order", await page.js(`[...document.querySelectorAll('#grid .card')].map(c => c.dataset.id).join() === window.__tb.store.board.buttons.filter(b => b.tab === 'home').sort((a, b) => a.slot - b.slot).map(b => b.id).join()`));
  check("device: 'For you' row shows 4", !!(await page.wait(`document.querySelectorAll('#foryou .card').length === 4`)));
  check("device: photos come from offline storage (blob URLs)", !!(await page.wait(`[...document.querySelectorAll('#grid .card img')].length === 9 && [...document.querySelectorAll('#grid .card img')].every(i => i.src.startsWith('blob:') && i.naturalWidth > 0)`)));
  check("device: 'Not here' button has the question-mark placeholder", await page.js(`!!document.querySelector('[data-id="b_nothere"] .ph.nothere svg')`));
  check("device: Yes/No bar and real <button>s with labels", await page.js(`document.getElementById('yes').tagName === 'BUTTON' && [...document.querySelectorAll('#grid .card')].every(c => c.tagName === 'BUTTON' && c.getAttribute('aria-label'))`));
  await page.shot("02-home");

  await page.click('#grid [data-id="b_water"]');
  check("tap: now-saying bar shows the phrase", !!(await page.wait(`document.querySelector('.now-words')?.textContent === 'I want water'`)));
  check("tap: button is locked while waiting", await page.js(`document.querySelector('#grid [data-id="b_water"]').classList.contains('locked')`));
  const how = await page.wait(`window.__tb.state.lastSpoke`, 6000);
  check("tap: spoke using the cached audio file", how === "audio", "spoke via: " + how);
  await page.click('#grid [data-id="b_water"]');
  await page.click('#grid [data-id="b_water"]');
  check("waiting bar is running", !!(await page.wait(`!!document.querySelector('#nowbar.waiting .wait-fill.run')`)));
  await page.shot("03-waiting");
  check("wait ends: 'Say it again' is offered", !!(await page.wait(`!!document.querySelector('#say-again.offer')`, 6000)));
  check("wait ends: button unlocked", await page.js(`!document.querySelector('#grid .locked')`));
  await page.click("#say-again");
  await sleep(300);
  await page.click("#yes");
  check("yes: now-saying bar shows Yes", !!(await page.wait(`document.querySelector('.now-words')?.textContent === 'Yes'`)));

  const taps = await until(async () => { const t = await events("tap"); return t.length ? t : null; }, 8000);
  const tap = taps && taps.find((e) => e.button_id === "b_water");
  check("events: tap reached the server with the contract fields", !!tap && tap.tab === "home" && tap.slot === 2 && tap.mode === "independent" && !!tap.conv_id && /^[0-9a-f-]{36}$/.test(tap.id) && !!tap.t, JSON.stringify(tap));
  check("events: 2 repeats logged, not spoken", (await until(async () => (await events("repeat")).length === 2, 5000)) === true);
  const waitEnd = (await until(async () => { const w = await events("wait_end"); return w.length ? w : null; }, 5000)) || [];
  check("events: wait_end with outcome unknown", waitEnd.some((e) => e.button_id === "b_water" && e.outcome === "unknown" && e.conv_id === tap?.conv_id));
  check("events: say_again logged", !!(await until(async () => (await events("say_again")).some((e) => e.button_id === "b_water"), 5000)));
  check("events: yes logged with conv_id and mode", !!(await until(async () => (await events("yes")).some((e) => e.conv_id && e.mode === "independent"), 5000)));
  check("events: app_open logged with version", (await events("app_open")).some((e) => !!e.version));
  const convEnd = await until(async () => { const c = await events("conv_end"); return c.length ? c : null; }, 9000);
  check("events: conv_end after the quiet gap, with turns", !!convEnd && convEnd[0].conv_id === tap?.conv_id && convEnd[0].turns === 2, JSON.stringify(convEnd));

  // opens -> follow-up tab, Back, body figure
  await page.click('#grid [data-id="b_hungry"]');
  check("opens: Hungry shows the Food tab", !!(await page.wait(`document.querySelector('#top .title')?.textContent === 'Food' && document.querySelectorAll('#grid .card').length === 6`)));
  check("opens: Back button is there", await page.js(`!!document.getElementById('back')`));
  check("opens: other buttons stay live while one is waiting", await page.js(`(() => { document.querySelector('#grid [data-id="b_chips"]').click(); return document.querySelector('.now-words').textContent === 'I want chips'; })()`));
  await page.shot("04-food");
  check("events: tab_open logged", !!(await until(async () => (await events("tab_open")).some((e) => e.tab === "food"), 5000)));
  check("quiet: follow-up tab returns home after the conversation ends", !!(await page.wait(`document.querySelector('#top .title')?.textContent === 'Home'`, 9000)));

  await page.click('#grid [data-id="b_hurts"]');
  check("body: figure with 12 tap zones and 3 buttons below", !!(await page.wait(`document.querySelectorAll('#figure .zone').length === 12 && document.querySelectorAll('#extras .extra').length === 3`)));
  check("body: arm id covers both sides", await page.js(`document.querySelectorAll('#figure .zone[data-id="bp_arm"]').length === 2`));
  await page.click('#figure .zone[data-id="bp_head"]');
  check("body: tapping the head says the phrase", !!(await page.wait(`document.querySelector('.now-words')?.textContent === 'I have a headache'`)));
  await page.shot("05-body");
  check("events: body part tap logged", !!(await until(async () => (await events("tap")).some((e) => e.button_id === "bp_head" && e.tab === "body"), 5000)));
  await page.click("#back");
  await page.wait(`document.querySelector('#top .title')?.textContent === 'Home'`);

  // fallback voice when a button has no audio
  await page.click('#tabs [data-tab="chat"]');
  await page.wait(`!!document.querySelector('#grid [data-id="b_thanks"]')`);
  await page.js(`window.__tb.state.lastSpoke = null`);
  await page.click('#grid [data-id="b_thanks"]');
  const how2 = await page.wait(`window.__tb.state.lastSpoke`, 8000);
  check("no audio file: falls back to the built-in voice", how2 === "tts" || how2 === "none", "spoke via: " + how2 + " (headless browsers may have no voices)");
  await page.click('#tabs [data-tab="home"]');

  // big words
  await page.click('#grid [data-id="b_help"]');
  await page.wait(`!!document.getElementById('now-main')`);
  await page.hold("#now-main", 900);
  check("long press on now-saying: full-screen big words", !!(await page.wait(`document.querySelector('#bigwords .bigtext')?.textContent === 'I need help'`)));
  await page.shot("06-bigwords");
  await page.click("#bigwords");

  // teach mode via 2 s hold on the profile area
  await page.hold("#profile", 600);
  check("profile: a short hold does nothing", await page.js(`!document.querySelector('.sheet')`));
  await page.hold("#profile", 2300);
  check("profile: a 2 s hold opens the helper menu", !!(await page.wait(`!!document.querySelector('.sheet #menu-teach')`)));
  await page.shot("07-menu");
  await page.click("#menu-teach");
  check("teach mode: clear banner is showing", !!(await page.wait(`!document.getElementById('banner').hidden && document.getElementById('banner').classList.contains('teach')`)));
  await page.click('#grid [data-id="b_tired"]');
  check("teach mode: tap logged as modeled", !!(await until(async () => (await events("tap")).some((e) => e.button_id === "b_tired" && e.mode === "modeled"), 6000)));
  await page.shot("08-teach");
  check("teach mode: switches itself off after 10 minutes (timer set)", await page.js(`(() => { const left = window.__tb.state.teachUntil - Date.now(); return left > 9.5 * 60000 && left <= 10 * 60000; })()`));
  await page.click("#teach-off");
  check("teach mode: banner gone when off", await page.js(`document.getElementById('banner').hidden`));

  // practice
  await page.hold("#profile", 2300);
  await page.wait(`!!document.querySelector('#menu-practice')`);
  await page.click("#menu-practice");
  check("practice: starts with 2 choices, the right one glowing", !!(await page.wait(`document.querySelectorAll('#practice-choices .choice').length === 2 && document.querySelectorAll('#practice-choices .choice.glow').length === 1`)));
  await page.shot("09-practice");
  const target = await page.js(`document.querySelector('#practice-choices .choice.glow').dataset.id`);
  await page.click("#practice-choices .choice:not(.glow)");
  check("practice: a wrong pick says try again", !!(await page.wait(`document.getElementById('practice-msg').classList.contains('again')`)));
  await page.click("#practice-choices .choice.glow");
  check("practice: the right pick turns green", !!(await page.wait(`document.getElementById('practice-msg')?.classList.contains('good')`)));
  const pr = await until(async () => { const p = await events("practice"); return p.length >= 2 ? p : null; }, 6000);
  check("events: practice tries logged (target, chosen, correct, choices, helped)", !!pr && pr.some((e) => e.target_id === target && e.correct === false && e.chosen_id !== target && e.choices === 2 && e.helped === true) && pr.some((e) => e.target_id === target && e.correct === true && e.chosen_id === target && e.helped === true), JSON.stringify(pr));
  check("practice: streak state kept in IndexedDB", !!(await page.wait(`new Promise((ok) => { const r = indexedDB.open('talk-buttons'); r.onsuccess = () => { const q = r.result.transaction('practice').objectStore('practice').getAll(); q.onsuccess = () => ok(q.result.some((x) => x.id === ${JSON.stringify(target)} && x.tries === 2 && x.correct === 1)); }; })`)));
  check("practice: moves on to the next one", !!(await page.wait(`document.getElementById('practice-msg')?.textContent === 'Tap a picture'`, 8000)));
  await page.click("#practice-stop");
  check("practice: stop goes back to the board", await page.js(`document.getElementById('screen').hidden && !document.getElementById('app').hidden`));

  // error reporting
  await page.js(`setTimeout(() => { throw new Error('smoke-test-error'); }, 0); Promise.reject(new Error('smoke-test-rejection')); true`);
  const errs = await until(async () => { const e = await events("error"); return e.length >= 2 ? e : null; }, 6000);
  check("events: window.onerror and unhandledrejection reported with version", !!errs && errs.some((e) => e.message.includes("smoke-test-error") && e.version) && errs.some((e) => e.message.includes("smoke-test-rejection")), JSON.stringify(errs && errs.map((e) => e.message)));
  page.problems = page.problems.filter((p) => !p.includes("smoke-test-"));

  // ------------------------------------------------------------ offline
  check("service worker is controlling the page", !!(await page.wait(`navigator.serviceWorker.ready.then(() => !!navigator.serviceWorker.controller)`, 10000)));
  await page.send("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
  // The service worker has its own network stack; block its target too.
  const targets = await fetch(`http://127.0.0.1:${CDP_PORT}/json`).then((r) => r.json());
  const swTargets = [];
  for (const t of targets.filter((x) => x.type === "service_worker")) {
    const ws = new WebSocket(t.webSocketDebuggerUrl);
    await new Promise((ok) => { ws.onopen = ok; });
    ws.send(JSON.stringify({ id: 1, method: "Network.enable" }));
    ws.send(JSON.stringify({ id: 2, method: "Network.emulateNetworkConditions", params: { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 } }));
    swTargets.push(ws);
  }
  await sleep(300);
  const before = (await events()).length;
  await page.reload();
  check("offline: app shell and board load with no network", !!(await page.wait(`document.querySelectorAll('#grid .card').length === 10 && navigator.onLine === false`, 10000)));
  check("offline: photos still show", !!(await page.wait(`[...document.querySelectorAll('#grid .card img')].length === 9 && [...document.querySelectorAll('#grid .card img')].every(i => i.src.startsWith('blob:') && i.naturalWidth > 0)`)));
  await page.js(`window.__tb.state.lastSpoke = null`);
  await page.click('#grid [data-id="b_shower"]');
  const how3 = await page.wait(`window.__tb.state.lastSpoke`, 6000);
  check("offline: tap still speaks from the stored audio", how3 === "audio", "spoke via: " + how3);
  check("offline: events wait in the IndexedDB queue", !!(await page.wait(`new Promise((ok) => { const r = indexedDB.open('talk-buttons'); r.onsuccess = () => { const q = r.result.transaction('events').objectStore('events').getAll(); q.onsuccess = () => ok(q.result.some((e) => e.type === 'tap' && e.button_id === 'b_shower')); }; })`)));
  await sleep(1800);
  check("offline: nothing reached the server", (await events()).length === before);
  await page.shot("10-offline");
  for (const ws of swTargets) { ws.send(JSON.stringify({ id: 3, method: "Network.emulateNetworkConditions", params: { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 } })); }
  await page.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  check("back online: queued events are sent", !!(await until(async () => (await events("tap")).some((e) => e.button_id === "b_shower"), 12000)));
  check("back online: queue is emptied", !!(await page.wait(`new Promise((ok) => { const r = indexedDB.open('talk-buttons'); r.onsuccess = () => { const q = r.result.transaction('events').objectStore('events').count(); q.onsuccess = () => ok(q.result === 0); }; })`, 8000)));
  const state1 = await mock("/_debug/state");
  check("events: ids are unique on the server (no duplicates from resends)", new Set(state1.events.map((e) => e.id)).size === state1.events.length);
  for (const ws of swTargets) ws.close();

  // board version change is picked up (media first, then swap)
  await adminPost("/api/buttons", { id: "b_water", tab: "home", slot: 2, label: "Water 2", say: "I want water please", urgent: false, opens: "", kind: "phrase" });
  await page.hold("#profile", 2300);
  await page.wait(`!!document.querySelector('#menu-refresh')`);
  await page.click("#menu-refresh");
  check("refresh: a changed board shows up with its new audio stored", !!(await page.wait(`document.querySelector('#grid [data-id="b_water"] .lbl')?.textContent === 'Water 2'`, 8000)));
  check("device problems: no console errors or exceptions", page.problems.length === 0, page.problems.join(" | "));
  await page.close();

  // ------------------------------------------------------------ admin
  page = await Page.open(`${APP}?api=${API}#pair=admin-token`);
  check("admin: Edit and His week controls appear", !!(await page.wait(`!!document.getElementById('edit-toggle') && !!document.getElementById('stats-open') && window.__tb.state.role === 'admin'`, 10000)));
  await page.shot("11-admin-home");
  await page.click("#edit-toggle");
  check("admin: edit banner and an 'Add a button' cell", !!(await page.wait(`document.getElementById('banner').classList.contains('edit') && !!document.querySelector('#grid .card.add')`)));
  await page.shot("12-edit-mode");
  await page.click('#grid [data-id="b_tired"]');
  check("admin: tapping a button opens the editor with its values", !!(await page.wait(`document.getElementById('edit-say')?.value === 'I am tired' && document.getElementById('edit-label').value === 'Tired'`)));
  await page.shot("13-editor");

  // photo: push a real file through the library input and check the client-side resize
  const doc = await page.send("DOM.getDocument");
  const input = await page.send("DOM.querySelector", { nodeId: doc.root.nodeId, selector: "#edit-file-library" });
  await page.send("DOM.setFileInputFiles", { nodeId: input.nodeId, files: [photoFile] });
  check("admin: chosen photo becomes a JPEG preview", !!(await page.wait(`document.querySelector('#edit-photo img')?.src.startsWith('data:image/jpeg;base64,')`, 6000)));
  const dims = await page.js(`new Promise((ok) => { const i = new Image(); i.onload = () => ok([i.naturalWidth, i.naturalHeight]); i.src = document.querySelector('#edit-photo img').src; })`);
  check("admin: photo resized to at most 720 px", Array.isArray(dims) && Math.max(...dims) === 720, JSON.stringify(dims));

  await page.js(`(() => { const set = (id, v) => { const e = document.getElementById(id); e.value = v; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); }; set('edit-say', 'I am very tired'); set('edit-label', 'Sleepy'); document.getElementById('edit-urgent').checked = true; set('edit-opens', 'chat'); return true; })()`);
  await page.click("#edit-hear");
  check("admin: 'Hear it' asks the server for a preview of the typed words", !!(await until(async () => (await mock("/_debug/state")).previews.includes("I am very tired"), 5000)));
  const v0 = (await mock("/_debug/state")).board.version;
  await page.click("#edit-save");
  check("admin: save closes the editor", !!(await page.wait(`document.getElementById('screen').hidden`, 8000)));
  const saved = (await mock("/_debug/state")).board;
  const b = saved.buttons.find((x) => x.id === "b_tired");
  check("admin: server has the new label, phrase, urgent, opens, tab, slot", !!b && b.label === "Sleepy" && b.say === "I am very tired" && b.urgent === true && b.opens === "chat" && b.tab === "home" && b.slot === 6, JSON.stringify(b));
  check("admin: server stored the uploaded photo as a .jpg", !!b && /^\/media\/[0-9a-f]{64}\.jpg$/.test(b.img), b && b.img);
  check("admin: board version went up", saved.version > v0);
  check("admin: board on screen shows the saved button and photo", !!(await page.wait(`document.querySelector('#grid [data-id="b_tired"] .lbl')?.textContent === 'Sleepy' && document.querySelector('#grid [data-id="b_tired"] img')?.src.startsWith('blob:') && document.querySelector('#grid [data-id="b_tired"] img').naturalWidth === 720`, 8000)));

  // add
  await page.click("#grid .card.add");
  await page.wait(`!!document.getElementById('edit-say')`);
  check("admin: new button gets the next free spot", await page.js(`document.getElementById('edit-slot').value === '10' && document.getElementById('edit-tab').value === 'home' && !document.getElementById('edit-remove')`));
  await page.js(`(() => { const e = document.getElementById('edit-say'); e.value = 'I want music'; const l = document.getElementById('edit-label'); l.value = 'Music'; return true; })()`);
  await page.click("#edit-save");
  check("admin: added button appears on the board", !!(await page.wait(`[...document.querySelectorAll('#grid .card .lbl')].some(l => l.textContent === 'Music')`, 8000)));
  const added = (await mock("/_debug/state")).board.buttons.find((x) => x.label === "Music");
  check("admin: server has the added button", !!added && added.slot === 10 && added.say === "I want music" && added.kind === "phrase");

  // move onto a taken spot = swap
  await page.click(`#grid [data-id="${added.id}"]`);
  await page.wait(`!!document.getElementById('edit-slot')`);
  await page.js(`(() => { const e = document.getElementById('edit-slot'); e.value = '0'; e.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  await page.click("#edit-save");
  await page.wait(`document.getElementById('screen').hidden`, 8000);
  const swapped = (await mock("/_debug/state")).board.buttons;
  check("admin: choosing a taken spot swaps the two buttons", swapped.find((x) => x.id === added.id).slot === 0 && swapped.find((x) => x.id === "b_bathroom").slot === 10);

  // remove (two taps)
  await page.wait(`!!document.querySelector('#grid [data-id="${added.id}"]')`);
  await page.click(`#grid [data-id="${added.id}"]`);
  await page.wait(`!!document.getElementById('edit-remove')`);
  await page.click("#edit-remove");
  check("admin: remove asks for a second tap", await page.js(`document.getElementById('edit-remove').textContent.includes('again')`));
  await page.click("#edit-remove");
  check("admin: removed button leaves the board", !!(await page.wait(`document.getElementById('screen').hidden && !document.querySelector('#grid [data-id="${added.id}"]')`, 8000)));
  check("admin: server no longer has it", !(await mock("/_debug/state")).board.buttons.some((x) => x.id === added.id));
  await page.click("#edit-toggle");

  // admin taps are not logged as his
  const tapsBefore = (await events("tap")).length;
  await page.click('#grid [data-id="b_help"]');
  await sleep(2500);
  check("admin: taps on the admin phone are not logged as usage", (await events("tap")).length === tapsBefore);

  // his week
  await page.click("#stats-open");
  check("stats: KPIs load", !!(await page.wait(`document.querySelectorAll('#kpis .kpi').length === 3`, 8000)));
  check("stats: per-button progress bars toward 100 with shown/helped counts", await page.js(`(() => { const p = document.querySelector('#progress .prog[data-button="b_bathroom"]'); return !!p && p.querySelector('[role=progressbar]').getAttribute('aria-valuenow') === '42' && p.querySelector('.prog-n').textContent === '42 / 100' && p.querySelector('.prog-sub').textContent === 'shown 30 · helped 12'; })()`));
  check("stats: a button past 100 shows as familiar", await page.js(`document.querySelector('#progress .prog[data-button="b_hungry"] .prog-n').textContent.startsWith('Familiar')`));
  check("stats: suggestions (not here / unused / practice)", await page.js(`document.querySelectorAll('#tips .tip').length === 3 && document.querySelector('#tips').textContent.includes('5× on Food')`));
  check("stats: app errors listed", await page.js(`document.getElementById('stats-body').textContent.includes('smoke-test-error')`));
  await page.shot("14-stats");
  await page.js(`(() => { document.getElementById('notes-text').value = 'smoke test note'; return true; })()`);
  await page.click("#notes-save");
  check("stats: notes saved to the server", !!(await until(async () => (await mock("/_debug/state")).notes.text === "smoke test note", 5000)));
  check("stats: voice list loads with the current voice marked", !!(await page.wait(`document.querySelectorAll('#voice-body .voice').length === 3 && document.querySelector('#voice-body .voice.on')?.dataset.voice === 'voice_a'`, 6000)));
  await page.click('#voice-body .voice[data-voice="voice_b"] .use');
  check("stats: picking a voice saves it", !!(await until(async () => (await mock("/_debug/state")).board.settings.voice_id === "voice_b", 5000)));
  check("stats: picker shows the new voice in use", !!(await page.wait(`document.querySelector('#voice-body .voice.on')?.dataset.voice === 'voice_b'`, 6000)));
  await page.js(`(() => { document.getElementById('pair-name').value = 'Test phone'; return true; })()`);
  await page.click("#pair-make");
  const url = await page.wait(`document.getElementById('pair-url')?.value`, 6000);
  const st = await mock("/_debug/state");
  const tok = url && /#pair=(.+)$/.exec(url);
  check("stats: pairing link made, token registered as device", !!tok && st.tokens[tok[1]]?.role === "device" && st.tokens[tok[1]].name === "Test phone", String(url));
  await page.js(`document.getElementById('stats').scrollTop = 100000`);
  await page.shot("15-stats-bottom");
  await page.click("#stats-back");
  check("admin problems: no console errors or exceptions", page.problems.length === 0, page.problems.join(" | "));

  // a made link really pairs
  if (tok) {
    await page.goto(`${APP}?api=${API}#pair=${tok[1]}`);
    await page.reload();
    check("pairing: the new link pairs as a device", !!(await page.wait(`window.__tb && window.__tb.state.role === 'device' && window.__tb.state.name === 'Test phone' && !document.getElementById('edit-toggle') && document.querySelectorAll('#grid .card').length === 10`, 10000)));
  }
  // ------------------------------------------------------------ self-update
  const oldVersion = await page.js(`self.TB_VERSION`);
  const vfile = path.join(site, "version.js");
  writeFileSync(vfile, readFileSync(vfile, "utf8").replace(/TB_VERSION = "[^"]+"/, 'TB_VERSION = "9.9.9-test"'));
  await page.js(`navigator.serviceWorker.getRegistration().then((r) => r.update()).then(() => true)`);
  check("update: a new version installs and waits", !!(await page.wait(`navigator.serviceWorker.getRegistration().then((r) => !!r.waiting)`, 15000)));
  check("update: it does not interrupt while the app is in use", await page.js(`self.TB_VERSION === ${JSON.stringify(oldVersion)}`));
  await page.js(`window.__tb.state.lastTouch = 0; true`); // pretend nobody has touched it for a while
  check("update: when idle the app reloads itself on the new version", !!(await page.wait(`self.TB_VERSION === '9.9.9-test' && document.querySelectorAll('#grid .card').length === 10`, 30000)));
  check("update: old shell cache is cleared", !!(await page.wait(`caches.keys().then((k) => k.filter((x) => x.startsWith('tb-shell-')).join() === 'tb-shell-9.9.9-test')`, 8000)));

  // a bad link
  await page.js(`indexedDB.deleteDatabase('talk-buttons'); localStorage.clear(); true`);
  await page.goto(`${APP}?api=${API}#pair=not-a-real-token-123`);
  await page.reload();
  check("pairing: a bad token lands on the not-set-up screen", !!(await page.wait(`document.getElementById('setup-msg')?.textContent.includes('did not work')`, 10000)));
  await page.close();

  try { rmSync(profile, { recursive: true, force: true }); } catch (e) { /* browser may still hold it */ }
}

main()
  .catch((e) => { failed++; console.error("TEST RUN CRASHED:", e); })
  .finally(async () => {
    for (const p of procs) { try { p.kill(); } catch (e) { /* ignore */ } }
    const passed = results.filter((r) => r.ok).length;
    console.log(`\n${passed} passed, ${failed} failed`);
    await sleep(200);
    process.exit(failed ? 1 : 0);
  });
