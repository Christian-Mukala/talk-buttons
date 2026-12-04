// Speaking. One shared <audio> element, unlocked on the first touch so later
// plays work on iPhone (including ones not directly inside a tap, such as the
// practice prompt). Media elements keep playing with the silent switch on;
// navigator.audioSession "playback" covers newer iOS versions as well.
// There is deliberately no microphone code in v1.
import { mediaUrl, abs } from "./media.js";

// 0.05 s of silence, used only to unlock the audio element.
const SILENCE = "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=";

const player = new Audio();
player.preload = "auto";
player.setAttribute("playsinline", "");

let unlocked = false;
let sessionType = "playback";

/**
 * iPhone audio session: "playback" plays with the silent switch on;
 * "play-and-record" is needed while the microphone is open, or the sound can
 * move to the earpiece. No effect where the API does not exist.
 */
export function setAudioSessionType(type) {
  sessionType = type;
  try {
    if (navigator.audioSession) navigator.audioSession.type = type;
  } catch (e) { /* not supported */ }
}
let playToken = 0;
let speaking = false;

export function isSpeaking() { return speaking; }

export function setupAudio() {
  setAudioSessionType(sessionType);

  const unlock = () => {
    if (unlocked) return;
    unlocked = true;
    setAudioSessionType(sessionType);
    // Only prime the element if nothing real is about to play on it.
    if (!speaking) {
      player.src = SILENCE;
      const p = player.play();
      if (p && p.catch) p.catch(() => {});
    }
    try {
      if (window.speechSynthesis) speechSynthesis.getVoices(); // warm the voice list
    } catch (e) { /* ignore */ }
  };
  window.addEventListener("pointerdown", unlock, { capture: true, passive: true });
  window.addEventListener("touchend", unlock, { capture: true, passive: true });
  window.addEventListener("keydown", unlock, { capture: true, passive: true });
}

export function stopSpeaking() {
  playToken++;
  speaking = false;
  try { player.pause(); } catch (e) { /* ignore */ }
  try { if (window.speechSynthesis) speechSynthesis.cancel(); } catch (e) { /* ignore */ }
}

// The phone voice is only the fallback (ElevenLabs is the real voice). Android and
// iPhone usually default to a woman's voice, so pick a man's English voice when the
// phone has one. Names are the only hint browsers give.
const MALE_HINTS = /\b(male|man|guy|daniel|alex|fred|aaron|arthur|gordon|rishi|tom|oliver|james|reed|eddy|rocko|grandpa|ralph)\b|en-us-x-(iom|iol|tpd)|en-gb-x-(gbd|rjs)|#male/i;
const FEMALE_HINTS = /female|woman|samantha|karen|victoria|susan|zira|moira|tessa|fiona|ava|allison|serena|kate|sfg|tpf|tpc/i;
let chosenVoice;
function maleVoice() {
  if (chosenVoice !== undefined && chosenVoice !== null) return chosenVoice;
  try {
    const all = (window.speechSynthesis && speechSynthesis.getVoices()) || [];
    if (!all.length) return null; // list not loaded yet; try again next time
    const en = all.filter((v) => /^en[-_]/i.test(v.lang || ""));
    const male = en.filter((v) => MALE_HINTS.test(v.name + " " + v.voiceURI) && !FEMALE_HINTS.test(v.name));
    const pick = male.find((v) => /en[-_]US/i.test(v.lang) && v.localService) || male.find((v) => /en[-_]US/i.test(v.lang)) || male[0] || null;
    chosenVoice = pick;
    return pick;
  } catch (e) { return null; }
}

function speakWithPhone(text, token) {
  return new Promise((resolve) => {
    if (!text || !window.speechSynthesis || typeof SpeechSynthesisUtterance === "undefined") return resolve("none");
    let done = false;
    const finish = (how) => { if (!done) { done = true; resolve(how); } };
    try {
      const u = new SpeechSynthesisUtterance(text);
      u.lang = document.documentElement.lang || "en-US";
      const v = maleVoice();
      if (v) { u.voice = v; u.lang = v.lang; }
      u.rate = 0.95;
      u.onend = () => finish("tts");
      u.onerror = () => finish("none");
      speechSynthesis.cancel();
      speechSynthesis.speak(u);
      // Safety net: some browsers never fire onend.
      setTimeout(() => finish("tts"), Math.min(12000, 1500 + text.length * 90));
    } catch (e) {
      finish("none");
    }
    void token;
  });
}

function playUrl(url, token) {
  return new Promise((resolve) => {
    let done = false;
    const cleanup = () => {
      player.removeEventListener("ended", onEnd);
      player.removeEventListener("error", onErr);
      clearTimeout(guard);
    };
    const finish = (ok) => { if (!done) { done = true; cleanup(); resolve(ok); } };
    const onEnd = () => finish(true);
    const onErr = () => finish(false);
    // If playback never reports an end (stalled network stream), move on.
    const guard = setTimeout(() => finish(token === playToken ? !player.paused : true), 15000);
    player.addEventListener("ended", onEnd);
    player.addEventListener("error", onErr);
    try {
      player.src = url;
      player.currentTime = 0;
    } catch (e) { /* currentTime can throw before metadata loads */ }
    const p = player.play();
    if (p && p.catch) p.catch(() => finish(false));
  });
}

/**
 * Say something. `audio` is a media path from the board ("" for none);
 * `text` is the fallback for the phone's built-in voice.
 * Resolves with how it was said: "audio", "tts", "none" or "stopped".
 */
export async function speak({ audio = "", text = "", direct = false } = {}) {
  stopSpeaking();
  const token = playToken;
  speaking = true;
  let how = "none";
  try {
    // Stored copy first; `direct` lets admin previews stream straight from the server.
    const url = audio ? (mediaUrl(audio) || (direct || navigator.onLine ? abs(audio) : "")) : "";
    if (url) {
      const ok = await playUrl(url, token);
      if (token !== playToken) return "stopped";
      if (ok) how = "audio";
    }
    if (how === "none") {
      how = await speakWithPhone(text, token);
      if (token !== playToken) return "stopped";
    }
  } finally {
    if (token === playToken) speaking = false;
  }
  return how;
}
