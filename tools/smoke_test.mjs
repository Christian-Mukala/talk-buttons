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
import { fileURLToPath, pathToFileURL } from "node:url";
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

/**
 * A looping "someone talking" WAV for Chrome's fake microphone: 0.9 s of
 * speech-like sound (voice-pitched harmonics with a syllable rhythm), then
 * 2.1 s of near silence. 48 kHz mono 16-bit.
 */
function makeSpeechWav(file) {
  const rate = 48000, total = rate * 3, voiced = rate * 0.9;
  const pcm = Buffer.alloc(total * 2);
  let seed = 7;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff - 0.5; };
  for (let i = 0; i < total; i++) {
    let v = rnd() * 0.002; // room noise
    if (i < voiced) {
      const t = i / rate;
      const f0 = 130 + 25 * Math.sin(2 * Math.PI * 2.5 * t);
      const syll = 0.55 + 0.45 * Math.sin(2 * Math.PI * 5 * t);
      const edge = Math.min(1, i / 1200, (voiced - i) / 1200);
      let h = 0;
      for (let k = 1; k <= 10; k++) h += Math.sin(2 * Math.PI * f0 * k * t) / k;
      v += 0.22 * h * syll * edge + rnd() * 0.04 * syll * edge;
    }
    pcm.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(v * 32767))), i * 2);
  }
  const head = Buffer.alloc(44);
  head.write("RIFF", 0); head.writeUInt32LE(36 + pcm.length, 4); head.write("WAVE", 8); head.write("fmt ", 12);
  head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22); head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * 2, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34); head.write("data", 36);
  head.writeUInt32LE(pcm.length, 40);
  writeFileSync(file, Buffer.concat([head, pcm]));
}

/** The detector, resampler and WAV writer, checked directly (no browser). */
async function unitTests() {
  globalThis.Audio = class { setAttribute() {} }; // js/audio.js builds one <audio> when it loads
  const L = await import(pathToFileURL(path.join(ROOT, "js", "listen.js")).href);
  const noise = (n, level) => Float32Array.from({ length: n }, () => (Math.random() - 0.5) * 2 * level);
  const tone = (n, level) => Float32Array.from({ length: n }, (_, i) => level * Math.sin(2 * Math.PI * 220 * i / 16000) + (Math.random() - 0.5) * 0.004);
  const feed = (d, samples) => { let st = "quiet"; for (let i = 0; i < samples.length; i += 683) st = d.push(samples.subarray(i, i + 683)); return st; };

  for (const rate of [48000, 44100, 16000]) {
    const r = L.createResampler(rate);
    let out = 0;
    for (let i = 0; i < 50; i++) out += r(new Float32Array(2048)).length; // 2048-sample chunks, like the worklet
    const want = Math.round(50 * 2048 * 16000 / rate);
    check(`unit: resampler ${rate} -> 16000 keeps the right length`, Math.abs(out - want) <= 2, `${out} vs ${want}`);
  }
  {
    const r = L.createResampler(48000);
    const sine = Float32Array.from({ length: 48000 }, (_, i) => 0.5 * Math.sin(2 * Math.PI * 300 * i / 48000));
    const out = r(sine);
    let peak = 0; for (const v of out) peak = Math.max(peak, Math.abs(v));
    let crossings = 0; for (let i = 1; i < out.length; i++) if ((out[i - 1] < 0) !== (out[i] < 0)) crossings++;
    check("unit: resampler keeps a 300 Hz tone a 300 Hz tone", peak > 0.45 && Math.abs(crossings - 600) <= 2, `peak ${peak.toFixed(2)}, crossings ${crossings}`);
  }
  let d = L.createDetector();
  check("unit: 6 s of room noise is not speech", feed(d, noise(16000 * 6, 0.003)) === "quiet" && !d.speaking && d.take().length === 0);
  d = L.createDetector();
  feed(d, noise(16000, 0.003));
  check("unit: a 60 ms click is not speech", feed(d, tone(960, 0.3)) === "quiet" && feed(d, noise(16000, 0.003)) === "quiet");
  d = L.createDetector();
  feed(d, noise(16000, 0.003));
  const st1 = feed(d, tone(16000, 0.2));
  check("unit: speech start is detected", st1 === "speech" && d.speaking);
  const st2 = feed(d, noise(8000, 0.003));
  check("unit: 0.5 s of quiet does not end it", st2 === "speech");
  const st3 = feed(d, noise(8000, 0.003));
  const pcm = d.take();
  check("unit: ~0.9 s of quiet ends it", st3 === "speech-end" && d.done);
  check("unit: the clip is the speech plus lead-in and tail (about 2.2 s)", pcm instanceof Int16Array && pcm.length > 16000 * 1.9 && pcm.length < 16000 * 2.5, (pcm.length / 16000).toFixed(2) + " s");
  d = L.createDetector();
  feed(d, noise(8000, 0.003));
  const st4 = feed(d, tone(16000 * 12, 0.2));
  check("unit: non-stop sound is cut at 10 s", st4 === "speech-end" && d.take().length === 160000);
  d = L.createDetector();
  feed(d, noise(16000 * 3, 0.02)); // a noisy room
  check("unit: the threshold follows the noise floor (steady loud-ish noise is not speech)", !d.speaking && d.floor > 0.008, "floor " + d.floor.toFixed(4));

  const wav = L.wavBytes(Int16Array.from([0, 1000, -1000, 32767, -32768]));
  const dv = new DataView(wav.buffer);
  const tag = (o) => String.fromCharCode(wav[o], wav[o + 1], wav[o + 2], wav[o + 3]);
  check("unit: WAV has a plain 44-byte header, 16 kHz mono 16-bit",
    wav.length === 54 && tag(0) === "RIFF" && tag(8) === "WAVE" && tag(12) === "fmt " && tag(36) === "data" &&
    dv.getUint32(4, true) === 46 && dv.getUint16(20, true) === 1 && dv.getUint16(22, true) === 1 && dv.getUint32(24, true) === 16000 &&
    dv.getUint32(28, true) === 32000 && dv.getUint16(32, true) === 2 && dv.getUint16(34, true) === 16 && dv.getUint32(40, true) === 10 &&
    dv.getInt16(46, true) === 1000 && dv.getInt16(52, true) === -32768);
  check("unit: base64 round-trips", Buffer.from(L.base64(wav), "base64").equals(Buffer.from(wav)));
  check("unit: 10 s of audio stays under the server's 1.6 MB base64 limit", L.wavBase64(new Int16Array(160000)).length < 1600000);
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

const queueListen = (replies) => mock("/_debug/listen", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ replies }) });
const listens = async () => (await mock("/_debug/state")).listens;
const lastOf = async (type, pred = () => true) => (await events(type)).filter(pred).pop();

async function openMenu(page) {
  await page.hold("#profile", 2300);
  return page.wait(`!!document.querySelector('.sheet #menu-listen')`);
}

/** Listening (conversation mode), with Chrome's fake microphone playing a speech-like clip on a loop. */
async function listeningTests() {
  await adminPost("/api/settings", { wait_seconds: 5, quiet_end_seconds: 4 });
  let page = await Page.open(`${APP}?api=${API}#pair=device-token`);
  await page.wait(`document.querySelectorAll('#grid .card').length >= 9`, 10000);
  check("listen: off by default, no pill, no microphone", await page.js(`window.__tb.state.listening === false && !document.getElementById('listen-pill') && !window.__tb.micInfo().ready`));

  // refused
  await page.js(`navigator.mediaDevices.__real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices); navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('no', 'NotAllowedError')); true`);
  await openMenu(page);
  await page.click("#menu-listen");
  check("listen: microphone refused -> switched back off and said plainly", !!(await page.wait(`!document.getElementById('toast').hidden && document.getElementById('toast').textContent.includes('not allowed') && window.__tb.state.listening === false && !document.getElementById('listen-pill')`, 5000)));
  await page.js(`navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('no', 'NotFoundError')); true`);
  await openMenu(page);
  await page.click("#menu-listen");
  check("listen: no microphone -> switched back off and said plainly", !!(await page.wait(`document.getElementById('toast').textContent.includes('No microphone') && window.__tb.state.listening === false`, 5000)));
  await page.js(`navigator.mediaDevices.getUserMedia = navigator.mediaDevices.__real; true`);

  // on
  await openMenu(page);
  await page.click("#menu-listen");
  check("listen: switch on -> microphone open, 'Listening on' pill showing", !!(await page.wait(`window.__tb.state.listening === true && window.__tb.micInfo().ready && document.getElementById('listen-pill')?.textContent === 'Listening on'`, 8000)));
  const info = await page.js(`window.__tb.micInfo()`);
  check("listen: capture uses the AudioWorklet path", info.how === "worklet", JSON.stringify(info));
  check("listen: nothing is fed to the recorder outside a waiting window", info.feeding === false);
  await page.shot("20-listening-on");

  // yes/no question naming a button
  const n0 = (await listens()).length;
  await queueListen([{ kind: "yesno", buttons: ["b_chips"] }]);
  await page.js(`window.__tb.state.lastSpoke = null`);
  await page.click('#grid [data-id="b_hungry"]');
  check("listen: not recording while the phone is still speaking", await page.js(`window.__tb.micInfo().feeding === false && window.__tb.state.wait && window.__tb.state.wait.listening === false`));
  check("listen: after it finishes speaking the bar says it is listening", !!(await page.wait(`document.getElementById('wait-sub')?.textContent === 'Listening for an answer' && window.__tb.micInfo().feeding === true && !!window.__tb.state.lastSpoke`, 6000)));
  await page.shot("21-listening-bar");
  check("heard yesno: full-screen Yes / No with the named button's photo", !!(await page.wait(`!!document.querySelector('#question.heard #question-yes') && !!document.querySelector('#question-no') && !!document.querySelector('#question-back') && document.querySelector('#question-about .q-label')?.textContent === 'Chips' && !!document.querySelector('#question-about img')`, 12000)));
  await page.shot("22-heard-yesno");
  const rec = (await listens())[n0];
  const tap = await until(() => lastOf("tap", (e) => e.button_id === "b_hungry"), 6000);
  check("listen: upload was a valid 16 kHz mono 16-bit WAV within the length limit", !!rec && rec.valid === true && rec.rate === 16000 && rec.channels === 1 && rec.bits === 16 && rec.seconds > 0.4 && rec.seconds <= 12, JSON.stringify(rec));
  check("listen: the clip really contains the sound (not silence)", !!rec && rec.peak > 1500, "peak " + (rec && rec.peak));
  check("listen: upload carried the spoken button_id and the conv_id", !!rec && !!tap && rec.button_id === "b_hungry" && rec.conv_id === tap.conv_id);
  check("events: heard logged with kind, conv_id, button_id (and no words)", !!(await until(async () => { const e = await lastOf("heard"); return e && e.kind === "yesno" && e.button_id === "b_hungry" && e.conv_id === tap.conv_id && !("text" in e); }, 6000)));
  check("events: wait_end is 'answered'", !!(await until(async () => { const e = await lastOf("wait_end", (x) => x.button_id === "b_hungry"); return e && e.outcome === "answered" && e.conv_id === tap.conv_id; }, 6000)));
  check("heard: the waited button is unlocked and the recorder is idle again", await page.js(`window.__tb.state.wait === null && !document.querySelector('#content .locked') && window.__tb.micInfo().feeding === false`));
  check("device: no 'Heard:' text bubble on a device phone", await page.js(`!document.getElementById('heard')`));

  // he answers Yes -> it listens again -> "chips or cookies?"
  await queueListen([{ kind: "choice", buttons: ["b_chips", "b_cookies"] }]);
  await page.click("#question-yes");
  check("yes on the big screen: says Yes and goes back to the board", !!(await page.wait(`document.getElementById('screen').hidden && document.querySelector('.now-words')?.textContent === 'Yes'`, 4000)));
  check("yes also opens a listening window (nothing locked)", !!(await page.wait(`window.__tb.state.wait && window.__tb.state.wait.listening === true && window.__tb.state.wait.lockId === null && !document.querySelector('#content .locked')`, 6000)));
  check("heard choice: only the named buttons, large, with the Yes / No bar", !!(await page.wait(`[...document.querySelectorAll('#choice .card')].map(c => c.dataset.id).join() === 'b_chips,b_cookies' && !document.getElementById('grid') && document.getElementById('screen').hidden && document.getElementById('yes').offsetHeight > 40 && document.querySelector('#top .title').textContent === 'Which one?' && !!document.getElementById('back')`, 12000)));
  await page.shot("23-heard-choice");
  check("events: wait_end for the Yes window is 'answered'", !!(await until(async () => { const e = await lastOf("wait_end", (x) => x.button_id === "yes"); return e && e.outcome === "answered"; }, 6000)));
  check("listen: after Yes the upload still names the last real button", (await listens()).pop().button_id === "b_hungry");

  // he picks one -> someone just answers
  await queueListen([{ kind: "reply" }]);
  await page.click('#choice [data-id="b_chips"]');
  check("choice: picking one says it", !!(await page.wait(`document.querySelector('.now-words')?.textContent === 'I want chips'`, 4000)));
  check("heard reply: nothing changes on screen, no 'Say it again' offer", !!(await until(async () => { const e = await lastOf("wait_end", (x) => x.button_id === "b_chips"); return e && e.outcome === "answered"; }, 14000)) && await page.js(`document.getElementById('screen').hidden && !!document.getElementById('choice') && !document.querySelector('#say-again.offer') && window.__tb.state.wait === null`));
  check("conversation stayed open while listening (quiet gap is shorter than the wait)", (await events("conv_end")).filter((e) => e.conv_id === tap.conv_id).length === 0 && await page.js(`!!window.__tb.state.conv`));

  // who -> people tab; open -> named tab
  await queueListen([{ kind: "who", tab: "people" }]);
  await page.click("#yes");
  check("heard who: shows the People tab", !!(await page.wait(`document.querySelector('#top .title')?.textContent === 'People' && !document.getElementById('choice')`, 14000)));
  await queueListen([{ kind: "open", tab: "food" }]);
  await page.click("#no");
  check("heard open: shows the tab the server named", !!(await page.wait(`document.querySelector('#top .title')?.textContent === 'Food' && document.getElementById('yes').offsetHeight > 40`, 14000)));
  await queueListen([{ kind: "open", tab: "" }]);
  await page.click("#yes");
  check("heard open with no tab: stays where it is", !!(await until(async () => (await listens()).pop().answered === "open" && (await lastOf("heard")).kind === "open", 14000)) && await page.js(`document.querySelector('#top .title')?.textContent === 'Food'`));

  await page.click('#tabs [data-tab="food"]'); // chosen by hand now, so it will not jump home when things go quiet

  // nothing understood -> unanswered + say it again
  await queueListen([{ kind: "none" }, { kind: "none" }, { kind: "none" }, { kind: "none" }]);
  const heardBefore = (await events("heard")).length;
  await page.click('#grid [data-id="b_lunch"]');
  check("nothing heard: wait_end is 'unanswered'", !!(await until(async () => { const e = await lastOf("wait_end", (x) => x.button_id === "b_lunch"); return e && e.outcome === "unanswered"; }, 16000)));
  check("nothing heard: 'Say it again' is offered, no heard event", await page.js(`!!document.querySelector('#say-again.offer')`) && (await events("heard")).length === heardBefore);

  // server error and slow server -> today's behaviour
  await queueListen([{ kind: "fail" }]);
  await page.click('#grid [data-id="b_dinner"]');
  check("listen call fails: falls back to outcome 'unknown' and offers 'Say it again'", !!(await until(async () => { const e = await lastOf("wait_end", (x) => x.button_id === "b_dinner"); return e && e.outcome === "unknown"; }, 16000)) && !!(await page.wait(`!!document.querySelector('#say-again.offer') && window.__tb.state.wait === null`, 3000)));
  await queueListen([{ kind: "slow" }]);
  await page.click('#grid [data-id="b_nuts"]');
  const t0 = Date.now();
  check("listen call slower than 8 s: gives up, outcome 'unknown'", !!(await until(async () => { const e = await lastOf("wait_end", (x) => x.button_id === "b_nuts"); return e && e.outcome === "unknown"; }, 22000)), `after ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  await sleep(2500); // let the slow mock reply drain

  // offline -> plain waiting, no capture
  await queueListen([]);
  await page.click('#tabs [data-tab="home"]');
  await page.send("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
  await page.wait(`navigator.onLine === false`, 3000);
  const nOff = (await listens()).length;
  await page.click('#grid [data-id="b_shower"]');
  check("offline: plain waiting bar, microphone not used", !!(await page.wait(`document.getElementById('wait-sub')?.textContent === 'Waiting for an answer' && window.__tb.micInfo().feeding === false`, 6000)));
  await page.wait(`window.__tb.state.wait === null`, 9000);
  await page.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  check("offline: outcome 'unknown', nothing uploaded", !!(await until(async () => { const e = await lastOf("wait_end", (x) => x.button_id === "b_shower"); return e && e.outcome === "unknown"; }, 12000)) && (await listens()).length === nOff);

  // yes/no with no button named, and the automatic return
  await queueListen([{ kind: "yesno", buttons: [] }]);
  await page.click('#grid [data-id="b_tired"]');
  check("heard yesno with no button named: big Yes / No without a photo", !!(await page.wait(`!!document.querySelector('#question.heard #question-yes') && !document.getElementById('question-about')`, 14000)));
  const shown = Date.now();
  check("big Yes / No goes back by itself after about 12 s", !!(await page.wait(`document.getElementById('screen').hidden`, 16000)) && Date.now() - shown > 10500, `${((Date.now() - shown) / 1000).toFixed(1)} s`);

  // interrupting: another button during the listening window cancels it
  await queueListen([]);
  const nInt = (await listens()).length;
  await page.click('#grid [data-id="b_help"]');
  await page.wait(`window.__tb.state.wait && window.__tb.state.wait.listening === true`, 6000);
  await page.click('#grid [data-id="b_bathroom"]');
  check("tapping another button mid-listen: the old window is dropped while the phone speaks", await page.js(`window.__tb.state.wait.buttonId === 'b_bathroom' && window.__tb.state.wait.listening === false && window.__tb.micInfo().feeding === false`));
  await page.wait(`window.__tb.state.wait === null`, 16000);
  check("device problems (listening): no console errors or exceptions", page.problems.length === 0, page.problems.join(" | "));

  // remembered across a restart
  await page.reload();
  check("listen: the switch is remembered after a restart (pill shows)", !!(await page.wait(`window.__tb && window.__tb.state.listening === true && !!document.getElementById('listen-pill')`, 10000)));
  check("listen: microphone is not opened before the first touch", await page.js(`window.__tb.micInfo().ready === false`));
  await page.hold("#profile", 60);
  check("listen: microphone re-opens at the first touch", !!(await page.wait(`window.__tb.micInfo().ready === true`, 6000)));

  // off
  await openMenu(page);
  check("listen: menu shows it is on", await page.js(`document.getElementById('menu-listen').getAttribute('aria-pressed') === 'true'`));
  await page.click("#menu-listen");
  check("listen: switch off -> pill gone, microphone released", !!(await page.wait(`window.__tb.state.listening === false && !document.getElementById('listen-pill') && window.__tb.micInfo().ready === false`, 5000)));
  const nOffSwitch = (await listens()).length;
  await page.click('#grid [data-id="b_water"]');
  check("listening off: plain waiting, outcome 'unknown', nothing uploaded", !!(await until(async () => { const e = await lastOf("wait_end", (x) => x.button_id === "b_water"); return e && e.outcome === "unknown"; }, 14000)) && (await listens()).length === nOffSwitch);
  await page.click("#yes");
  await sleep(600);
  check("listening off: Yes opens no waiting window", await page.js(`window.__tb.state.wait === null`));
  await page.close();

  // ---- admin runs the same flow, sees the words briefly, logs nothing
  page = await Page.open(`${APP}?api=${API}#pair=admin-token`);
  await page.wait(`window.__tb && window.__tb.state.role === 'admin' && document.querySelectorAll('#grid .card').length >= 9`, 10000);
  await openMenu(page);
  await page.click("#menu-listen");
  check("admin: listening switches on, compact pill beside Edit / His week", !!(await page.wait(`window.__tb.micInfo().ready && !!document.querySelector('#listen-pill.compact') && !!document.getElementById('edit-toggle')`, 8000)));
  check("admin: header still fits the screen", await page.js(`document.getElementById('top').scrollWidth <= document.getElementById('top').clientWidth + 1`));
  const evBefore = (await events()).filter((e) => ["heard", "wait_end", "tap"].includes(e.type)).length;
  await queueListen([{ kind: "yesno", buttons: ["b_chips"], text: "Do you want chips?" }]);
  await page.click('#grid [data-id="b_hungry"]');
  check("admin: the whole flow runs (big Yes / No with the photo)", !!(await page.wait(`!!document.querySelector('#question.heard #question-yes') && document.querySelector('#question-about .q-label')?.textContent === 'Chips'`, 14000)));
  check("admin: 'Heard: …' bubble shows what the server heard", await page.js(`!document.getElementById('heard').hidden && document.getElementById('heard').textContent.includes('Do you want chips?')`));
  await page.shot("24-admin-heard");
  check("admin: the upload used the admin token", (await listens()).pop().role === "admin");
  check("admin: the bubble goes away after a few seconds", !!(await page.wait(`document.getElementById('heard').hidden && document.getElementById('heard').textContent === ''`, 9000)));
  await page.click("#question-back");
  await sleep(2500);
  check("admin: no usage events (heard / wait_end / tap) are logged from the admin phone", (await events()).filter((e) => ["heard", "wait_end", "tap"].includes(e.type)).length === evBefore);
  const stored = await page.js(`new Promise((ok) => { const r = indexedDB.open('talk-buttons'); r.onsuccess = () => { const db = r.result; const out = []; const tx = db.transaction(['kv', 'events', 'practice']); for (const n of ['kv', 'events', 'practice']) { const q = tx.objectStore(n).getAll(); q.onsuccess = () => out.push(JSON.stringify(q.result)); } tx.oncomplete = () => ok(out.join('') + JSON.stringify(Object.entries(localStorage)) + JSON.stringify(Object.entries(sessionStorage))); }; })`);
  const serverEvents = JSON.stringify(await events());
  check("privacy: the heard words are not in the phone's storage or in any event", !stored.includes("Do you want chips") && !serverEvents.includes("Do you want chips") && !stored.includes("UklGR") && !serverEvents.includes("wav_b64"));
  check("privacy: the mock kept no audio either (only facts about each upload)", !JSON.stringify(await listens()).includes("UklGR"));
  check("admin problems (listening): no console errors or exceptions", page.problems.length === 0, page.problems.join(" | "));
  await openMenu(page);
  await page.click("#menu-listen");
  await page.wait(`window.__tb.state.listening === false`, 5000);
  await page.close();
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
  // A fake microphone that "hears" a looping speech-like clip, and no permission pop-up.
  const micFile = path.join(profile, "fake-mic.wav");
  makeSpeechWav(micFile);
  start(CHROME, ["--headless=new", `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${profile}`,
    "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", `--use-file-for-fake-audio-capture=${micFile}`,
    "--autoplay-policy=no-user-gesture-required", "--no-first-run", "--no-default-browser-check", "--mute-audio", "about:blank"]);

  await unitTests();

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

  await listeningTests();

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
