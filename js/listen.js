// Listening (conversation mode).
//
// The microphone is opened once, when a helper switches Listening on, and the
// stream is kept so the phone never asks for permission again mid-conversation.
// Audio only reaches the recorder during a capture window (the waiting bar,
// after the phone has finished speaking). A simple energy detector finds one
// stretch of speech; that stretch is turned into a 16 kHz mono 16-bit WAV in
// memory, handed to the caller for POST /api/listen, and dropped. Nothing is
// written to storage here, ever.

import { setAudioSessionType } from "./audio.js";


export const TARGET_RATE = 16000;
const FRAME = 320;              // 20 ms at 16 kHz
const START_FRAMES = 8;         // ~150 ms clearly above the noise floor = speech started
const END_FRAMES = 45;          // ~900 ms of quiet after speech = speech ended
const PREROLL_FRAMES = 15;      // keep 300 ms from before the start
const MAX_SAMPLES = TARGET_RATE * 10; // hard cap: 10 s of audio
const MIN_THRESHOLD = 0.012;    // never treat anything quieter than this as speech
const FLOOR_FACTOR = 3.5;       // "clearly above" = this many times the noise floor
const MAX_FLOOR = 0.05;

// ---------------------------------------------------------------- pure helpers (also used by the tests)

/** Streaming downsampler: any input rate -> 16 kHz, by averaging each output sample's span. */
export function createResampler(inRate, outRate = TARGET_RATE) {
  const step = inRate / outRate;
  let pos = 0;       // position of the next output sample, in input samples, relative to this chunk
  let acc = 0, n = 0;
  return function resample(input) {
    if (step <= 1.0001) return Float32Array.from(input);
    const out = new Float32Array(Math.ceil((input.length - pos) / step) + 1);
    let o = 0;
    let end = pos + step;
    for (let i = 0; i < input.length; i++) {
      if (i >= end) {
        out[o++] = n ? acc / n : 0;
        acc = 0; n = 0;
        pos = end;
        end = pos + step;
      }
      if (i >= pos) { acc += input[i]; n++; }
    }
    pos -= input.length;
    return out.subarray(0, o);
  };
}

/**
 * Energy-based voice detector over 16 kHz samples.
 * push(samples) returns "speech-end" once a stretch of speech is complete.
 * `floor` carries the measured noise floor from one window to the next.
 */
export function createDetector(floor = 0.004) {
  let pending = new Float32Array(0);
  const preroll = [];
  let chunks = [];
  let total = 0;
  let loud = 0, quiet = 0;
  let speaking = false;
  let done = false;

  const threshold = () => Math.max(MIN_THRESHOLD, floor * FLOOR_FACTOR);

  function frame(f) {
    let sum = 0;
    for (let i = 0; i < f.length; i++) sum += f[i] * f[i];
    const rms = Math.sqrt(sum / f.length);
    const thr = threshold();
    if (!speaking) {
      if (rms > thr) {
        loud++;
      } else {
        loud = Math.max(0, loud - 2);
        // Track the room's background level, quickly downwards and slowly upwards.
        floor = Math.min(MAX_FLOOR, rms < floor ? floor * 0.7 + rms * 0.3 : floor * 0.95 + rms * 0.05);
      }
      preroll.push(f);
      if (preroll.length > PREROLL_FRAMES) preroll.shift();
      if (loud >= START_FRAMES) {
        speaking = true;
        quiet = 0;
        chunks = preroll.splice(0);
        total = chunks.length * FRAME;
      }
      return;
    }
    chunks.push(f);
    total += f.length;
    quiet = rms < thr * 0.6 ? quiet + 1 : 0;
    if (quiet >= END_FRAMES || total >= MAX_SAMPLES) done = true;
  }

  return {
    get speaking() { return speaking && !done; },
    get done() { return done; },
    get floor() { return floor; },
    /** Forget anything half-heard (used while the phone itself is making sound). */
    reset() { pending = new Float32Array(0); preroll.length = 0; chunks = []; total = 0; loud = 0; quiet = 0; speaking = false; done = false; },
    push(samples) {
      if (done) return "speech-end";
      const all = new Float32Array(pending.length + samples.length);
      all.set(pending);
      all.set(samples, pending.length);
      let i = 0;
      for (; i + FRAME <= all.length && !done; i += FRAME) frame(all.slice(i, i + FRAME));
      pending = all.slice(i);
      return done ? "speech-end" : (speaking ? "speech" : "quiet");
    },
    /** The captured speech as 16-bit samples (empty if none). */
    take() {
      const pcm = new Int16Array(Math.min(total, MAX_SAMPLES));
      let o = 0;
      for (const c of chunks) {
        for (let i = 0; i < c.length && o < pcm.length; i++) {
          const v = Math.max(-1, Math.min(1, c[i]));
          pcm[o++] = v < 0 ? v * 0x8000 : v * 0x7FFF;
        }
      }
      chunks = [];
      total = 0;
      return pcm;
    }
  };
}

/** Plain WAV: 44-byte header + 16-bit mono PCM. */
export function wavBytes(pcm, rate = TARGET_RATE) {
  const buf = new ArrayBuffer(44 + pcm.length * 2);
  const v = new DataView(buf);
  const text = (at, s) => { for (let i = 0; i < s.length; i++) v.setUint8(at + i, s.charCodeAt(i)); };
  text(0, "RIFF");
  v.setUint32(4, 36 + pcm.length * 2, true);
  text(8, "WAVE");
  text(12, "fmt ");
  v.setUint32(16, 16, true);       // fmt chunk size
  v.setUint16(20, 1, true);        // PCM
  v.setUint16(22, 1, true);        // mono
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true); // bytes per second
  v.setUint16(32, 2, true);        // bytes per sample frame
  v.setUint16(34, 16, true);       // bits per sample
  text(36, "data");
  v.setUint32(40, pcm.length * 2, true);
  for (let i = 0; i < pcm.length; i++) v.setInt16(44 + i * 2, pcm[i], true);
  return new Uint8Array(buf);
}

export function base64(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export const wavBase64 = (pcm) => base64(wavBytes(pcm));

// ---------------------------------------------------------------- microphone

const WORKLET = `
class TBMic extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Float32Array(2048); this.n = 0; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      for (let i = 0; i < ch.length; i++) {
        this.buf[this.n++] = ch[i];
        if (this.n === this.buf.length) { this.port.postMessage(this.buf.slice(0)); this.n = 0; }
      }
    }
    return true;
  }
}
registerProcessor("tb-mic", TBMic);
`;

const mic = {
  stream: null, ctx: null, source: null, node: null, sink: null,
  feeding: false,
  session: null,
  floor: 0.004,
  how: ""          // "worklet" | "script" (which capture path is in use)
};

export function micSupported() {
  return !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && (window.AudioContext || window.webkitAudioContext));
}
export function micReady() {
  return !!(mic.stream && mic.ctx && mic.stream.getAudioTracks().some((t) => t.readyState === "live"));
}
export function micInfo() {
  return { ready: micReady(), how: mic.how, rate: mic.ctx ? mic.ctx.sampleRate : 0, feeding: mic.feeding, floor: mic.floor };
}

// iPhone: with a live microphone the sound can move to the earpiece unless
// the page says it both plays and records.
const setSession = (type) => setAudioSessionType(type);

/** Open the microphone. Call from a tap. Throws the browser's error if refused or missing. */
export async function startMic() {
  if (micReady()) return;
  stopMic();
  if (!micSupported()) {
    const e = new Error("This browser cannot use the microphone here.");
    e.name = "NotSupportedError";
    throw e;
  }
  setSession("play-and-record");
  const Ctx = window.AudioContext || window.webkitAudioContext;
  // Create the audio engine first, while we are still inside the tap.
  const ctx = new Ctx();
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
      video: false
    });
  } catch (e) {
    try { ctx.close(); } catch (e2) { /* ignore */ }
    setSession("playback");
    throw e;
  }
  try {
    if (ctx.state !== "running") await ctx.resume();
    const source = ctx.createMediaStreamSource(stream);
    // A silent sink keeps the graph running without ever playing the mic back.
    const sink = ctx.createGain();
    sink.gain.value = 0;
    sink.connect(ctx.destination);
    let node = null;
    let how = "";
    if (ctx.audioWorklet && typeof AudioWorkletNode !== "undefined") {
      try {
        const url = URL.createObjectURL(new Blob([WORKLET], { type: "application/javascript" }));
        try { await ctx.audioWorklet.addModule(url); } finally { URL.revokeObjectURL(url); }
        node = new AudioWorkletNode(ctx, "tb-mic", { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, channelCountMode: "explicit" });
        node.port.onmessage = (ev) => onAudio(ev.data);
        how = "worklet";
      } catch (e) {
        node = null;
      }
    }
    if (!node) {
      node = ctx.createScriptProcessor(4096, 1, 1);
      node.onaudioprocess = (ev) => onAudio(new Float32Array(ev.inputBuffer.getChannelData(0)));
      how = "script";
    }
    node.connect(sink);
    Object.assign(mic, { stream, ctx, source, node, sink, how, feeding: false });
  } catch (e) {
    stream.getTracks().forEach((t) => t.stop());
    try { ctx.close(); } catch (e2) { /* ignore */ }
    setSession("playback");
    throw e;
  }
}

export function stopMic() {
  if (mic.session) mic.session.finish({ status: "aborted" });
  feed(false);
  try { if (mic.node) mic.node.disconnect(); } catch (e) { /* ignore */ }
  try { if (mic.stream) mic.stream.getTracks().forEach((t) => t.stop()); } catch (e) { /* ignore */ }
  try { if (mic.ctx) mic.ctx.close(); } catch (e) { /* ignore */ }
  Object.assign(mic, { stream: null, ctx: null, source: null, node: null, sink: null, how: "", feeding: false });
  setSession("playback");
}

/** Connect / disconnect the microphone from the recorder. The stream itself stays open. */
function feed(on) {
  if (!mic.source || !mic.node || mic.feeding === on) return;
  try {
    if (on) mic.source.connect(mic.node);
    else mic.source.disconnect(mic.node);
    mic.feeding = on;
  } catch (e) { /* ignore */ }
}

function onAudio(chunk) {
  const s = mic.session;
  if (!s || !mic.feeding) return;
  const now = performance.now();
  // Never record the phone's own voice: nothing while it speaks, and nothing
  // for a moment afterwards.
  if (s.isBusy && s.isBusy()) {
    s.detector.reset();
    s.holdUntil = now + s.settleMs;
    return;
  }
  if (now < s.holdUntil) return;
  const state = s.detector.push(s.resample(chunk));
  if (state === "speech-end") {
    mic.floor = s.detector.floor;
    s.finish({ status: "speech", pcm: s.detector.take() });
  }
}

/**
 * Listen for one stretch of speech.
 *   windowMs  how long to wait for speech to START (speech already under way may run past it)
 *   settleMs  how long to ignore the mic at first, and after the phone makes any sound
 *   isBusy    () => true while the phone itself is speaking
 * Returns { result, abort(), speaking() }. `result` resolves with one of
 *   { status: "speech", pcm }   { status: "silence" }   { status: "aborted" }   { status: "error" }
 */
export function capture({ windowMs, settleMs = 300, isBusy = null }) {
  if (mic.session) mic.session.finish({ status: "aborted" });
  let resolve;
  const result = new Promise((r) => { resolve = r; });
  if (!micReady() || !mic.ctx) {
    resolve({ status: "error" });
    return { result, abort() {}, speaking: () => false };
  }
  const session = {
    detector: createDetector(mic.floor),
    resample: createResampler(mic.ctx.sampleRate),
    holdUntil: performance.now() + settleMs,
    settleMs, isBusy,
    timers: [],
    over: false,
    finish(value) {
      if (session.over) return;
      session.over = true;
      session.timers.forEach(clearTimeout);
      if (mic.session === session) mic.session = null;
      feed(false);                 // stop feeding the recorder outside the window
      resolve(value);
    }
  };
  mic.session = session;
  (async () => {
    try {
      if (mic.ctx.state !== "running") await mic.ctx.resume();
    } catch (e) { /* checked below */ }
    if (session.over) return;
    if (!mic.ctx || mic.ctx.state !== "running") return session.finish({ status: "error" });
    feed(true);
    const windowEnd = () => {
      if (session.over) return;
      // Someone is mid-sentence: let them finish (the detector stops at 10 s at the latest).
      if (session.detector.speaking) {
        session.timers.push(setTimeout(() => {
          if (session.over) return;
          const pcm = session.detector.take();
          session.finish(pcm.length ? { status: "speech", pcm } : { status: "silence" });
        }, 11000));
        return;
      }
      mic.floor = session.detector.floor;
      session.finish({ status: "silence" });
    };
    session.timers.push(setTimeout(windowEnd, Math.max(0, windowMs)));
  })();
  return {
    result,
    abort: () => session.finish({ status: "aborted" }),
    speaking: () => !session.over && session.detector.speaking
  };
}
