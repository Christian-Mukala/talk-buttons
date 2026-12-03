"""Mock Talk Buttons server for local development. NOT used in production.

Implements the API contract with made-up sample data, in memory only:
placeholder pictures (flat colour PNGs) and placeholder audio (short beeps),
both built with the standard library. Nothing here is real or personal.

    python tools/mock_server.py            # listens on http://localhost:8841
    python tools/mock_server.py --port 9000

Tokens:   device-token (role device)     admin-token (role admin)
Debug:    GET /_debug/state   -> everything the mock has stored (no token)
          POST /_debug/bump   -> bump the board version (no token)
          POST /_debug/listen -> {"replies": [{"kind": "yesno", "buttons": ["b_chips"], "tab": "", "text": "..."}]}
                                 queues what the next /api/listen calls answer. Extra kinds for
                                 tests: "fail" (HTTP 500) and "slow" (answers after 9.5 s).
                                 With nothing queued, /api/listen answers kind "reply".
"""
import argparse
import base64
import hashlib
import io
import json
import math
import re
import struct
import threading
import uuid
import wave
import zlib
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

LOCK = threading.Lock()
MEDIA = {}   # "<sha>.<ext>" -> (content_type, bytes)
AUDIO = {}   # "<sha>.mp3" -> (content_type, bytes)
TOKENS = {
    "device-token": {"role": "device", "name": "Sample phone"},
    "admin-token": {"role": "admin", "name": "Sample admin"},
}
EVENTS = {}  # id -> event (de-duplicated by id, as the contract says)
BATCHES = []  # one entry per POST /api/events, for tests
NOTES = {"text": ""}
PREVIEWS = []  # texts sent to /api/tts-preview, for tests
LISTEN_QUEUE = []  # replies the next /api/listen calls will give (set with POST /_debug/listen)
LISTENS = []       # what each /api/listen call looked like (never the audio itself)
PAIR_BASE = "http://localhost:8000/"
ORIGIN_OK = re.compile(r"^(https://christian-mukala\.github\.io|http://(localhost|127\.0\.0\.1)(:\d+)?)$")


def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


# ---------------------------------------------------------------- placeholder media

def png_bytes(rgb, size=96):
    """A flat colour square with a lighter band, as a PNG."""
    r, g, b = rgb
    light = bytes((min(255, r + 50), min(255, g + 50), min(255, b + 50)))
    base = bytes((r, g, b))
    rows = []
    for y in range(size):
        row = bytearray(b"\x00")
        for x in range(size):
            row += light if (x + y) % 32 < 8 else base
        rows.append(bytes(row))
    raw = zlib.compress(b"".join(rows), 9)

    def chunk(kind, data):
        body = kind + data
        return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body) & 0xFFFFFFFF)

    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", raw) + chunk(b"IEND", b""))


def beep_bytes(text, voice=""):
    """A short tone as WAV. The pitch depends on the text so buttons sound different."""
    seed = int(hashlib.sha256((voice + "|" + text).encode()).hexdigest()[:4], 16)
    freq = 320 + seed % 500
    rate, secs = 16000, 0.35
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        n = int(rate * secs)
        frames = bytearray()
        for i in range(n):
            env = min(1.0, i / 400, (n - i) / 400)
            frames += struct.pack("<h", int(9000 * env * math.sin(2 * math.pi * freq * i / rate)))
        w.writeframes(bytes(frames))
    return buf.getvalue()


def put_image(data, ext, ctype):
    sha = hashlib.sha256(data).hexdigest()
    MEDIA[f"{sha}.{ext}"] = (ctype, data)
    return f"/media/{sha}.{ext}"


def tts(text):
    """Stands in for the real text-to-speech: returns an /audio path."""
    voice = BOARD["settings"].get("voice_id", "")
    data = beep_bytes(text, voice)
    sha = hashlib.sha256((voice + "|" + text).encode()).hexdigest()
    AUDIO[f"{sha}.mp3"] = ("audio/wav", data)  # a WAV behind an .mp3 name: fine for a mock
    return f"/audio/{sha}.mp3"


# ---------------------------------------------------------------- sample board

BOARD = {
    "version": 1,
    "updated": now_iso(),
    "settings": {"voice_id": "voice_a", "voice_name": "Sample voice A", "wait_seconds": 10,
                 "quiet_end_seconds": 15, "yes_audio": "", "no_audio": ""},
    "tabs": [
        {"id": "home", "name": "Home", "icon": "home", "order": 0, "in_nav": True},
        {"id": "food", "name": "Food", "icon": "food", "order": 1, "in_nav": True},
        {"id": "people", "name": "People", "icon": "people", "order": 2, "in_nav": True},
        {"id": "places", "name": "Places", "icon": "places", "order": 3, "in_nav": True},
        {"id": "chat", "name": "Chat", "icon": "chat", "order": 4, "in_nav": True},
        {"id": "body", "name": "Where does it hurt?", "icon": "body", "order": 5, "in_nav": False},
    ],
    "buttons": [],
}

VOICES = [
    {"voice_id": "voice_a", "name": "Sample voice A", "preview_url": ""},
    {"voice_id": "voice_b", "name": "Sample voice B", "preview_url": ""},
    {"voice_id": "voice_c", "name": "Sample voice C", "preview_url": ""},
]

SAMPLE = [
    # id, tab, slot, label, say, urgent, opens, kind, colour (None = no picture)
    ("b_bathroom", "home", 0, "Bathroom", "I need to use the bathroom", True, "", "phrase", (60, 110, 160)),
    ("b_hungry", "home", 1, "Hungry", "I am hungry", False, "food", "phrase", (170, 110, 50)),
    ("b_water", "home", 2, "Water", "I want water", False, "", "phrase", (50, 140, 170)),
    ("b_help", "home", 3, "Help", "I need help", True, "", "phrase", (170, 60, 60)),
    ("b_hurts", "home", 4, "Hurts", "Something hurts", True, "body", "phrase", (150, 70, 120)),
    ("b_headache", "home", 5, "Headache", "I have a headache", False, "", "phrase", (110, 90, 160)),
    ("b_tired", "home", 6, "Tired", "I am tired", False, "", "phrase", (70, 80, 130)),
    ("b_shower", "home", 7, "Shower", "I want to take a shower", False, "", "phrase", (60, 150, 140)),
    ("b_goout", "home", 8, "Go out", "I want to go out", False, "places", "phrase", (70, 140, 80)),
    ("b_nothere", "home", 9, "Not here", "What I want is not here", False, "", "nothere", None),
    ("b_breakfast", "food", 0, "Breakfast", "I want breakfast", False, "", "phrase", (190, 150, 60)),
    ("b_lunch", "food", 1, "Lunch", "I want lunch", False, "", "phrase", (150, 160, 70)),
    ("b_dinner", "food", 2, "Dinner", "I want dinner", False, "", "phrase", (150, 90, 60)),
    ("b_chips", "food", 3, "Chips", "I want chips", False, "", "phrase", (200, 170, 70)),
    ("b_cookies", "food", 4, "Cookies", "I want cookies", False, "", "phrase", (140, 100, 70)),
    ("b_nuts", "food", 5, "Nuts", "I want nuts", False, "", "phrase", (120, 90, 60)),
    ("b_person1", "people", 0, "Person one", "Person one", False, "", "phrase", (90, 90, 90)),
    ("b_person2", "people", 1, "Person two", "Person two", False, "", "phrase", (110, 110, 110)),
    ("b_walk", "places", 0, "For a walk", "I want to go for a walk", False, "", "phrase", (60, 130, 90)),
    ("b_car", "places", 1, "To the car", "I want to go to the car", False, "", "phrase", (90, 100, 130)),
    ("b_school", "places", 2, "To school", "I want to go to school", False, "", "phrase", (150, 120, 60)),
    ("b_hi", "chat", 0, "Hi", "Hi", False, "", "phrase", (80, 150, 150)),
    ("b_thanks", "chat", 1, "Thank you", "Thank you", False, "", "phrase", (130, 130, 70)),
    ("bp_head", "body", 0, "Head", "I have a headache", False, "", "bodypart", None),
    ("bp_throat", "body", 1, "Throat", "My throat hurts", False, "", "bodypart", None),
    ("bp_chest", "body", 2, "Chest", "My chest hurts", False, "", "bodypart", None),
    ("bp_stomach", "body", 3, "Stomach", "My stomach hurts", False, "", "bodypart", None),
    ("bp_arm", "body", 4, "Arm", "My arm hurts", False, "", "bodypart", None),
    ("bp_hand", "body", 5, "Hand", "My hand hurts", False, "", "bodypart", None),
    ("bp_leg", "body", 6, "Leg", "My leg hurts", False, "", "bodypart", None),
    ("bp_foot", "body", 7, "Foot", "My foot hurts", False, "", "bodypart", None),
    ("bp_back", "body", 8, "Back", "My back hurts", False, "", "bodypart", None),
    ("bp_tooth", "body", 9, "Tooth", "My tooth hurts", False, "", "bodypart", None),
    ("bp_ear", "body", 10, "Ear", "My ear hurts", False, "", "bodypart", None),
]


def seed():
    for bid, tab, slot, label, say, urgent, opens, kind, colour in SAMPLE:
        img = put_image(png_bytes(colour), "png", "image/png") if colour else ""
        # One button deliberately has no audio, to exercise the built-in-voice fallback.
        audio = "" if bid == "b_thanks" else tts(say)
        BOARD["buttons"].append({"id": bid, "tab": tab, "slot": slot, "label": label, "say": say,
                                 "img": img, "audio": audio, "urgent": urgent, "opens": opens, "kind": kind})
    BOARD["settings"]["yes_audio"] = tts("Yes")
    BOARD["settings"]["no_audio"] = tts("No")


def bump():
    BOARD["version"] += 1
    BOARD["updated"] = now_iso()


def label_of(bid):
    for b in BOARD["buttons"]:
        if b["id"] == bid:
            return b["label"]
    return bid


def for_you():
    """Top 4 per hour from stored independent taps; a fixed sample row when there are none."""
    counts = {}
    for e in EVENTS.values():
        if e.get("type") == "tap" and e.get("mode") == "independent":
            try:
                hour = datetime.fromisoformat(e["t"].replace("Z", "+00:00")).astimezone().hour
            except Exception:
                continue
            counts.setdefault(hour, {}).setdefault(e.get("button_id"), 0)
            counts[hour][e["button_id"]] += 1
    out = {str(h): ["b_hungry", "b_water", "b_goout", "b_hi"] for h in range(24)}
    for hour, per in counts.items():
        out[str(hour)] = [k for k, _ in sorted(per.items(), key=lambda kv: -kv[1])[:4]]
    return out


def stats(days):
    today = datetime.now().date()
    evs = list(EVENTS.values())
    rows = []
    for i in range(days - 1, -1, -1):
        d = today - timedelta(days=i)
        key = d.isoformat()
        mine = [e for e in evs if str(e.get("t", "")).startswith(key)]
        # A little made-up history so the page has something to draw.
        fake = 0 if i == 0 else 6 + (i * 5) % 9
        rows.append({
            "date": key,
            "taps": sum(1 for e in mine if e.get("type") == "tap") + fake * 3,
            "convs": sum(1 for e in mine if e.get("type") == "conv_end") + fake,
            "answered": 0, "unanswered": 0,
            "unknown": sum(1 for e in mine if e.get("type") == "conv_end") + fake,
            "repeats": sum(1 for e in mine if e.get("type") == "repeat") + fake // 3,
        })
    taps = {}
    modeled = {}
    helped = {}
    for e in evs:
        if e.get("type") == "tap":
            target = taps if e.get("mode") == "independent" else modeled
            target[e["button_id"]] = target.get(e["button_id"], 0) + 1
        if e.get("type") == "practice" and e.get("correct"):
            target = helped if e.get("helped") else taps
            target[e["target_id"]] = target.get(e["target_id"], 0) + 1
    sample_ind = {"b_hungry": 104, "b_bathroom": 42, "b_goout": 31, "b_water": 12}
    progress = []
    for b in BOARD["buttons"]:
        if b["kind"] == "nothere":
            continue
        progress.append({"button_id": b["id"], "label": b["label"],
                         "independent": taps.get(b["id"], 0) + sample_ind.get(b["id"], 0),
                         "modeled": modeled.get(b["id"], 0) + (30 if b["id"] == "b_bathroom" else 0),
                         "helped": helped.get(b["id"], 0) + (12 if b["id"] == "b_bathroom" else 0)})
    top = sorted(progress, key=lambda p: -p["independent"])[:4]
    return {
        "days": rows,
        "top": [{"button_id": p["button_id"], "label": p["label"], "count": p["independent"]} for p in top],
        "unused": [{"button_id": "b_tired", "label": label_of("b_tired"), "last_used": None},
                   {"button_id": "b_thanks", "label": label_of("b_thanks"), "last_used": None}],
        "progress": progress,
        "not_here": [{"tab": "food", "count": 5}],
        "practice": [{"button_id": "b_bathroom", "label": label_of("b_bathroom"), "tries": 10, "first_try_correct": 9}],
        "errors": [{"t": e["t"], "message": e.get("message", ""), "version": e.get("version", "")}
                   for e in evs if e.get("type") == "error"][-20:],
        "for_you": for_you(),
    }


# ---------------------------------------------------------------- HTTP

class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "TalkButtonsMock/1"

    def log_message(self, fmt, *args):  # quieter log
        print("%s %s" % (self.command, self.path))

    def cors(self):
        origin = self.headers.get("Origin", "")
        self.send_header("Vary", "Origin")  # always, or caches mix up CORS and non-CORS copies
        if ORIGIN_OK.match(origin):
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Access-Control-Allow-Headers", "X-TB-Token, Content-Type")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
            self.send_header("Access-Control-Max-Age", "600")

    def send_bytes(self, status, ctype, data, cache=False):
        self.send_response(status)
        self.cors()
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "public, max-age=31536000, immutable" if cache else "no-store")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def send_json(self, obj, status=200):
        self.send_bytes(status, "application/json; charset=utf-8", json.dumps(obj).encode("utf-8"))

    def fail(self, status, message):
        self.send_json({"error": message}, status)

    def read_json(self):
        length = int(self.headers.get("Content-Length") or 0)
        if length > 4 * 1024 * 1024:
            raise ValueError("body too large")
        raw = self.rfile.read(length) if length else b""
        return json.loads(raw.decode("utf-8")) if raw else {}

    def who(self):
        """The contract: X-TB-Token on every /api call, and no Authorization header at all."""
        if self.headers.get("Authorization") is not None:
            return None
        return TOKENS.get(self.headers.get("X-TB-Token", ""))

    def do_OPTIONS(self):
        self.send_response(204)
        self.cors()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        path, _, query = self.path.partition("?")
        base = path
        if base.startswith("/aac/"):
            base = base[4:]  # also answer under /aac, like the real server
        if base.startswith("/media/"):
            item = MEDIA.get(base[len("/media/"):])
            return self.send_bytes(200, item[0], item[1], cache=True) if item else self.fail(404, "no such picture")
        if base.startswith("/audio/"):
            item = AUDIO.get(base[len("/audio/"):])
            return self.send_bytes(200, item[0], item[1], cache=True) if item else self.fail(404, "no such audio")
        if base == "/_debug/state":
            with LOCK:
                return self.send_json({"board": BOARD, "events": list(EVENTS.values()), "batches": BATCHES,
                                       "notes": NOTES, "tokens": TOKENS, "previews": PREVIEWS,
                                       "listens": LISTENS, "listen_queue": LISTEN_QUEUE})
        if not base.startswith("/api/"):
            return self.fail(404, "not found")
        me = self.who()
        if not me:
            return self.fail(401, "bad or missing token")
        with LOCK:
            if base == "/api/ping":
                return self.send_json({"ok": True, "role": me["role"], "name": me["name"], "server_time": now_iso()})
            if base == "/api/board":
                return self.send_json(BOARD)
            if base == "/api/for-you":
                return self.send_json(for_you())
            if me["role"] != "admin":
                return self.fail(403, "admin only")
            if base == "/api/voices":
                return self.send_json(VOICES)
            if base == "/api/stats":
                m = re.search(r"days=(\d+)", query)
                return self.send_json(stats(max(1, min(90, int(m.group(1)) if m else 7))))
            if base == "/api/notes":
                return self.send_json(NOTES)
        self.fail(404, "not found")

    def do_POST(self):
        base = self.path.partition("?")[0]
        if base.startswith("/aac/"):
            base = base[4:]
        if base == "/_debug/bump":
            with LOCK:
                bump()
            return self.send_json({"ok": True, "version": BOARD["version"]})
        if base == "/_debug/listen":
            try:
                body = self.read_json()
            except Exception as e:
                return self.fail(400, "bad JSON: %s" % e)
            with LOCK:
                del LISTEN_QUEUE[:]
                LISTEN_QUEUE.extend(body.get("replies") or [])
            return self.send_json({"ok": True, "queued": len(LISTEN_QUEUE)})
        if base == "/api/listen":
            return self.listen()
        if not base.startswith("/api/"):
            return self.fail(404, "not found")
        me = self.who()
        if not me:
            return self.fail(401, "bad or missing token")
        try:
            body = self.read_json()
        except Exception as e:
            return self.fail(400, "bad JSON: %s" % e)
        with LOCK:
            if base == "/api/events":
                events = body.get("events")
                if not isinstance(events, list):
                    return self.fail(400, "events must be a list")
                stored = 0
                for e in events:
                    if not isinstance(e, dict) or not e.get("id") or not e.get("type"):
                        return self.fail(400, "each event needs id and type")
                    if e["id"] not in EVENTS:
                        EVENTS[e["id"]] = e
                        stored += 1
                BATCHES.append({"device_time": body.get("device_time"), "count": len(events), "stored": stored,
                                "role": me["role"]})
                return self.send_json({"ok": True, "stored": stored})
            if me["role"] != "admin":
                return self.fail(403, "admin only")
            if base == "/api/buttons":
                return self.save_button(body)
            if base == "/api/tts-preview":
                text = str(body.get("text", "")).strip()
                if not text:
                    return self.fail(400, "text is required")
                PREVIEWS.append(text)
                return self.send_json({"audio": tts(text)})
            if base == "/api/settings":
                allowed = ("voice_id", "voice_name", "wait_seconds", "quiet_end_seconds")
                voice_before = BOARD["settings"].get("voice_id")
                for k in allowed:
                    if k in body:
                        BOARD["settings"][k] = body[k]
                if BOARD["settings"].get("voice_id") != voice_before:
                    for b in BOARD["buttons"]:
                        if b["audio"]:
                            b["audio"] = tts(b["say"])
                    BOARD["settings"]["yes_audio"] = tts("Yes")
                    BOARD["settings"]["no_audio"] = tts("No")
                bump()
                return self.send_json(BOARD["settings"])
            if base == "/api/notes":
                NOTES["text"] = str(body.get("text", ""))
                return self.send_json(NOTES)
            if base == "/api/devices":
                name = str(body.get("name", "")).strip()
                role = body.get("role")
                if not name or role not in ("device", "admin"):
                    return self.fail(400, "name and role (device or admin) are required")
                token = "tok_" + uuid.uuid4().hex
                TOKENS[token] = {"role": role, "name": name}
                return self.send_json({"token": token, "pair_url": PAIR_BASE + "#pair=" + token})
        self.fail(404, "not found")

    def listen(self):
        """Stands in for the real speech-to-text: checks the WAV, then answers from the queue."""
        me = self.who()
        if not me:
            return self.fail(401, "bad or missing token")
        try:
            body = self.read_json()
        except Exception as e:
            return self.fail(400, "bad JSON: %s" % e)
        info = {"role": me["role"], "button_id": body.get("button_id"), "conv_id": body.get("conv_id"),
                "valid": False, "why": ""}
        try:
            b64 = body.get("wav_b64") or ""
            if len(b64) > 1600000:
                raise ValueError("too large")
            raw = base64.b64decode(b64, validate=True)
            if raw[:4] != b"RIFF" or raw[8:12] != b"WAVE" or raw[12:16] != b"fmt " or raw[36:40] != b"data":
                raise ValueError("not a plain 44-byte-header WAV")
            fmt, channels, rate, _, _, bits = struct.unpack("<HHIIHH", raw[20:36])
            data_len = struct.unpack("<I", raw[40:44])[0]
            samples = struct.unpack("<%dh" % ((len(raw) - 44) // 2), raw[44:44 + ((len(raw) - 44) // 2) * 2])
            peak = max((abs(x) for x in samples), default=0)
            info.update({"format": fmt, "channels": channels, "rate": rate, "bits": bits,
                         "seconds": round(len(samples) / float(rate or 1), 2), "data_len_ok": data_len == len(raw) - 44,
                         "peak": peak})
            info["valid"] = (fmt == 1 and channels == 1 and rate == 16000 and bits == 16
                             and info["data_len_ok"] and 0 < info["seconds"] <= 12.5)
        except Exception as e:
            info["why"] = str(e)
        with LOCK:
            reply = dict(LISTEN_QUEUE.pop(0)) if LISTEN_QUEUE else {"kind": "reply"}
            info["answered"] = reply.get("kind")
            LISTENS.append(info)
        kind = reply.get("kind", "reply")
        if kind == "fail":
            return self.fail(500, "listen failed (test)")
        if kind == "slow":
            import time
            time.sleep(9.5)
            kind = "reply"
        if not info["valid"] or kind == "none":
            return self.send_json({"heard": False, "kind": "none", "buttons": [], "tab": ""})
        out = {"heard": True, "kind": kind, "buttons": reply.get("buttons") or [], "tab": reply.get("tab") or ""}
        if me["role"] == "admin":
            out["text"] = reply.get("text") or "sample words"
        self.send_json(out)

    def save_button(self, body):
        for k in ("tab", "label", "say"):
            if not str(body.get(k, "")).strip():
                return self.fail(400, "%s is required" % k)
        if not any(t["id"] == body["tab"] for t in BOARD["tabs"]):
            return self.fail(400, "unknown tab")
        existing = next((b for b in BOARD["buttons"] if b["id"] == body.get("id")), None) if body.get("id") else None
        btn = existing or {"id": body.get("id") or "b_" + uuid.uuid4().hex[:8], "img": "", "audio": ""}
        image_data = body.get("image_data")
        if image_data:
            m = re.match(r"^data:image/(jpeg|png);base64,(.+)$", image_data, re.S)
            if not m:
                return self.fail(400, "image_data must be a jpeg or png data URL")
            raw = base64.b64decode(m.group(2))
            if len(raw) > 3 * 1024 * 1024:
                return self.fail(413, "image too large")
            ext = "jpg" if m.group(1) == "jpeg" else "png"
            btn["img"] = put_image(raw, ext, "image/" + m.group(1))
        btn.update({
            "tab": body["tab"], "slot": int(body.get("slot", 0)), "label": str(body["label"]),
            "say": str(body["say"]), "urgent": bool(body.get("urgent")), "opens": body.get("opens") or "",
            "kind": body.get("kind") or "phrase",
        })
        btn["audio"] = tts(btn["say"])
        if not existing:
            BOARD["buttons"].append(btn)
        bump()
        return self.send_json(btn)

    def do_DELETE(self):
        base = self.path.partition("?")[0]
        if base.startswith("/aac/"):
            base = base[4:]
        me = self.who()
        if not me:
            return self.fail(401, "bad or missing token")
        if me["role"] != "admin":
            return self.fail(403, "admin only")
        m = re.match(r"^/api/buttons/([^/]+)$", base)
        if not m:
            return self.fail(404, "not found")
        with LOCK:
            before = len(BOARD["buttons"])
            BOARD["buttons"] = [b for b in BOARD["buttons"] if b["id"] != m.group(1)]
            if len(BOARD["buttons"]) == before:
                return self.fail(404, "no such button")
            bump()
        self.send_json({"ok": True})


def main():
    global PAIR_BASE
    ap = argparse.ArgumentParser(description="Mock Talk Buttons server (sample data only)")
    ap.add_argument("--port", type=int, default=8841)
    ap.add_argument("--pair-base", default=PAIR_BASE, help="app URL used in generated pairing links")
    args = ap.parse_args()
    PAIR_BASE = args.pair_base
    seed()
    srv = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    print("Mock Talk Buttons server on http://localhost:%d" % args.port)
    print("  device link:  %s?api=http://localhost:%d#pair=device-token" % (PAIR_BASE, args.port))
    print("  admin link:   %s?api=http://localhost:%d#pair=admin-token" % (PAIR_BASE, args.port))
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
