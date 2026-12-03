# Talk Buttons (phone app)

A picture-button speech (AAC) app for one learner who does not read. He taps a
photo and the phone says a whole phrase. A second person (the admin) edits the
board and reads the usage numbers from their own phone.

This repository is **only the static front end**. It holds no names, photos or
board content: everything comes from the server at run time. The server is a
separate project; the two meet at the API contract (v1).

- No build step, no framework, no CDN, no external fonts. Plain ES modules.
- Installable PWA, works with no signal once it has loaded a board.
- Listening (conversation mode) is optional and off until a helper switches it on.

## Files

| File | What it is |
|---|---|
| `index.html` | Page skeleton (Yes/No bar, tab bar, containers) |
| `styles.css` | All styling. Dark, photo-first |
| `version.js` | **The app version.** One line, read by both the page and the service worker |
| `config.js` | `API_BASE`, the `?api=` override, `ADMIN_LOGS_USAGE` |
| `app.js` | The learner's screen: tabs, buttons, speaking, waiting bar, conversations, pairing, start-up, self-update |
| `js/util.js` | DOM helper `h()`, icons, uuid, long-press |
| `js/db.js` | IndexedDB: key/value, event queue, practice streaks |
| `js/api.js` | `fetch` wrapper that adds the `X-TB-Token` header |
| `js/media.js` | Offline copies of photos and audio (Cache API, handed out as `blob:` URLs) |
| `js/audio.js` | One shared `<audio>` element, unlock on first touch, built-in-voice fallback |
| `js/events.js` | Event queue: write to IndexedDB first, send in batches of 50 |
| `js/listen.js` | Listening: microphone, voice detector, 16 kHz WAV for `/api/listen` |
| `js/board.js` | Board load/refresh: download new media first, then swap |
| `js/practice.js` | "Find it" practice and its learning rules |
| `js/admin.js` | Button editor and the "His week" page (numbers, notes, voice, timing, pairing links) |
| `sw.js` | Service worker: caches the app shell |
| `manifest.json`, `icons/` | PWA install metadata and icons |
| `tools/` | Development only: mock server, end-to-end test, icon generator |

## Run it locally

Needs Python 3 and a browser. Two terminals, from the repository root:

```sh
python tools/mock_server.py                 # mock API on http://localhost:8841
python -m http.server 8000                  # the app on http://localhost:8000
```

Then open one of:

- learner's phone: <http://localhost:8000/?api=http://localhost:8841#pair=device-token>
- admin phone: <http://localhost:8000/?api=http://localhost:8841#pair=admin-token>
- not paired: <http://localhost:8000/?api=http://localhost:8841> in a private window

The mock holds made-up sample data in memory (flat-colour pictures, beeps for
audio) and forgets everything when it stops. `GET /_debug/state` shows what it
has stored. A device and an admin share one browser profile's storage, so the
last pairing link opened wins; use two browser profiles to see both at once.

`?api=` is honoured **only** when the page runs on localhost or the target is a
localhost server. A link to the public site can therefore never redirect the
saved token to another host.

### Tests

```sh
node tools/smoke_test.mjs                   # Node 22+, Python 3, Chrome or Edge
SHOTS=shots node tools/smoke_test.mjs       # also saves screenshots
```

It starts the mock server, a static server (on a temporary copy of the app) and
a headless browser at phone size, then drives the real app: pairing, board
load, taps and the event log, waiting bar, conversations, body figure, Teach
mode, practice, offline use and re-sync, error reporting, listening (with
Chrome's fake microphone playing a generated speech-like clip), the admin editor
(including a photo upload), stats, notes, voice, pairing links and the app
updating itself. Syntax only: `node --check app.js` (and each file in `js/`).

## Deploying

Serve the repository root as static files (GitHub Pages, branch root). Every
path in the app is relative, so it works from a sub-path such as
`/talk-buttons/`. Do not publish `tools/` output or anything personal.

**Releasing a change:** bump `TB_VERSION` in `version.js`. That renames the
shell cache, so each phone downloads the new files in the background, waits
until nobody is using the app (no touch for 60 s or app in the background, no
conversation, practice, editing or Teach mode), then reloads itself. If you add
or rename a file, also update the `SHELL` list in `sw.js`.

## How it works

### Pairing
A pairing link looks like `<app url>#pair=<token>`. The app stores the token in
IndexedDB (mirrored in localStorage), removes it from the address bar, and asks
`GET /api/ping` for its role. `admin` gets the Edit and "His week" controls.

iPhone note: a Home Screen app has its own storage, separate from Safari, and a
link tapped in Messages opens Safari. So the "Not set up yet" screen also has a
box to **paste the pairing link** inside the installed app. Add to Home Screen
first, open the app, paste.

### Board, media, offline
- `GET /api/board` on open, every 5 minutes, when the app comes back to the
  front and when the network returns.
- When `version`/`updated` differ, every photo and audio file of the new board
  is downloaded into the Cache API **before** the new board replaces the old
  one. Media the server answers with an error for (e.g. 404) does not block the
  swap; a network failure does, and is retried on the next refresh. After 3
  failed attempts on the same version the board is shown anyway.
- Media is fetched with CORS and `cache: "no-store"`, stored under its full
  URL, and used through `blob:` URLs, so photos and sound never need the
  network or the service worker.
- `navigator.storage.persist()` is requested so the phone keeps the data.

### Speaking, waiting, conversations
- Tap → play the cached audio; if there is none or it fails, the phone's
  built-in voice (`speechSynthesis`) says the `say` text.
- The "now saying" bar shows the photo and words. Tap = say again. Hold = the
  words full-screen for the other person to read.
- After a button speaks, a waiting bar runs for `settings.wait_seconds`. Only
  that button is locked: tapping it again logs `repeat` and stays silent. Every
  other button, Yes/No, Back and the tabs keep working. When the bar runs out
  the app logs `wait_end` with outcome `unknown` (no microphone in v1) and
  offers a "Say it again" button.
- Taps are grouped into a conversation (`conv_id`). After
  `settings.quiet_end_seconds` without a tap it logs `conv_end` with the number
  of turns. If the current screen was opened by a button's `opens`, it returns
  to Home at that point.
- `opens`: after a button speaks the app shows that tab, with a Back button.
- Buttons are drawn in `slot` order and never reordered. Small gaps in the slot
  numbers stay as empty cells so nothing shifts when a button is removed. Home
  is always 3 columns and every other tab 2 columns, so positions do not change
  as buttons are added.
- The `body` tab draws a figure; `bodypart` buttons are placed by id
  (`bp_head`, `bp_throat`, `bp_chest`, `bp_stomach`, and `bp_arm`, `bp_hand`,
  `bp_leg`, `bp_foot` on both sides). Any other button on that tab
  (`bp_back`, `bp_tooth`, `bp_ear`) is a button under the figure.
- "For you" row on Home: `GET /api/for-you`, the entry for the current hour.
  Hidden when empty.

### Listening (conversation mode)
Off by default. A helper switches it on in the helper options; the phone asks
for the microphone once, from that tap, and the choice is remembered. A
"Listening on" pill shows in the header the whole time it is on. If the
microphone is refused or missing it switches itself back off and says so.

- The microphone stream is opened once and kept, so there is no second
  permission prompt. It is connected to the recorder **only during the waiting
  bar**, and only after the phone has completely finished speaking, plus a
  300 ms pause. Nothing is captured while the app's own audio or the built-in
  voice is playing.
- `js/listen.js` reads the mic through an AudioWorklet (ScriptProcessor as a
  fallback), downsamples to 16 kHz mono and runs an energy detector: speech
  starts when the level stays clearly above the measured noise floor for about
  150 ms, ends after about 900 ms of quiet, hard cap 10 s. The constants are at
  the top of the file.
- No speech by the end of the bar: nothing is uploaded, `wait_end` is
  `unanswered`, and "Say it again" is offered.
- Speech: a 44-byte-header 16-bit WAV is built in memory, sent as
  `POST /api/listen {wav_b64, button_id, conv_id}` (8 s limit) and dropped. The
  audio and the words are never stored or logged by the app.
- The reply decides what he sees. Every question gives him Yes / No:
  - `yesno`: Yes and No fill the screen, with the photo of the button that was
    named if there is one, and "Back to buttons". Goes back by itself after
    12 s.
  - `choice`: only the named buttons, large, with the Yes / No bar under them.
  - `who`: the People tab (or the tab the server names). `open`: the named tab,
    or stay put. `reply`: nothing changes.
  - Any of these logs a `heard` event (`kind`, `conv_id`, `button_id`) and
    `wait_end` with outcome `answered`, and unlocks the button.
  - `none` (only noise): keeps listening for the rest of the bar.
- After he taps Yes, No or a button in answer, the phone speaks and listens
  again. Yes and No get their own listening window when Listening is on
  (nothing is locked); their `wait_end` uses `button_id` `"yes"` / `"no"`, and
  the upload carries the last real button he spoke.
- While the phone is listening the conversation's quiet timer does not end the
  conversation; the countdown starts again when the window closes.
- Offline, a failed call or one slower than 8 s: it behaves as if Listening
  were off (`wait_end` outcome `unknown`).
- Admin phones run the same flow (their usage events are still not logged).
  When the reply has `text` (admin tokens only) it is shown for 6 s as a
  "Heard: …" bubble and then discarded.
- iPhone: while Listening is on the app sets `navigator.audioSession.type` to
  `"play-and-record"` (and back to `"playback"` when off), where that exists.

### Helper options (hold the top-left title for 2 seconds)
For the people around him, kept out of his way:
- **Teach mode**: taps are logged with `mode: "modeled"`. A banner shows while
  it is on; it turns itself off after 10 minutes.
- **Listening**: on / off (above).
- **Find it**: practice (below).
- **Big Yes / No**: fills the screen with Yes and No.
- Check for new buttons; app version; how many events are waiting to send.

### Practice ("Find it")
The phone says "Find <label>" (built-in voice) and shows photos. Rules, all in
`js/practice.js` (`STAGES`):

| First-try-correct in a row, per button | Choices | Glow on the right answer |
|---|---|---|
| 0–9 | 2 | at once |
| 10–19 | 2 | after 2 s |
| 20–29 | 3 | after 3 s |
| 30–39 | 3 | after 5 s, faint |
| 40–49 | 4 | after 5 s, faint |
| 50+ | 4 | only after a miss |

A miss drops that button back one stage. Every button stays in rotation (a
shuffled pass through all of them, then again); nothing is shown less often for
being learned. The run per button lives in IndexedDB. Each try is logged as a
`practice` event; `helped` is true when the glow was visible at the moment of
the tap. A session pauses after 25 finds.

### Events
Everything is written to IndexedDB first and sent to `POST /api/events` in
batches of up to 50: shortly after each event, every 30 s, when the network
returns, and when the app is hidden. A batch is deleted locally only after the
server accepts it; ids are UUIDs so a resend is harmless. `window.onerror` and
`unhandledrejection` are sent as `error` events with the app version (at most
20 per session). A `heartbeat` goes out every 5 minutes.

On an **admin** phone, usage events (`tap`, `yes`, `no`, `repeat`, `wait_end`,
`say_again`, `tab_open`, `practice`, `conv_end`) are not logged, so testing the
board does not count as the learner's use or fire urgent pings. Change
`ADMIN_LOGS_USAGE` in `config.js` to log them.

### Admin
- **Edit** toggle: tap a button to change its photo (camera or library,
  shrunk in the browser to a JPEG of at most 720 px), words, label, tab, spot,
  what it opens, type and urgent ping; "Hear it" uses `/api/tts-preview`; Save;
  Remove (two taps). Picking a spot that is taken swaps the two buttons.
- **His week**: `/api/stats` (7 or 28 days), a progress bar per button toward
  100 independent taps with the shown (modeled) and helped counts, suggestions,
  app errors, notes (`/api/notes`), voice picker (`/api/voices` +
  `/api/settings`), timing, and "Make a pairing link" (`/api/devices`).

## What the server must do for this app
- Accept `X-TB-Token` on `/api/*` (the app never sends `Authorization`).
- `POST /api/listen` must be allowed by CORS like the other `/api/*` calls and
  accept a JSON body of up to about 450 KB (10 s of audio as base64).
- CORS for the app's origin on `/api/*` **and on `/media/*` and `/audio/*`**
  (the app fetches media with CORS to keep offline copies), allowing the
  `X-TB-Token` and `Content-Type` request headers and `GET, POST, DELETE`.
  Send `Vary: Origin` on media responses.
- Keep a button's picture when `POST /api/buttons` arrives without
  `image_data`.

## Accessibility and iPhone details
Real `<button>` elements with `aria-label`s (the full phrase), 44 px minimum
touch targets, no text selection, callouts, double-tap or pinch zoom, no
pull-to-refresh, safe-area insets, standalone display, 16 px form fields (so
iOS does not zoom when typing).

## Known gaps
- **Listening has only been run in desktop Chrome with a fake microphone** and
  against the mock server. Not yet checked on a real phone: how well the voice
  detector's thresholds suit a real room and real voices, Android Chrome's
  behaviour when the app goes to the background and comes back, and everything
  about iPhone (permission prompt inside a Home Screen app, whether sound stays
  on the loudspeaker with the mic open, `audioSession`).
- The voice detector is energy-based. Loud steady noise (TV, traffic) can look
  like speech; the server then answers "nothing heard" and the app carries on.
- The phone's own voice is kept out by not recording while it speaks plus a
  300 ms pause. Other apps' sound from the same phone is not filtered.
- The mock's audio is WAV beeps behind `.mp3` names; real MP3 playback and the
  real text-to-speech are not exercised by the tests.
- "Find <label>" in practice uses the phone's built-in voice.
- No pictogram search, and tabs cannot be edited from the app (no endpoint).
- If you add or rename a file, the `SHELL` list in `sw.js` must be updated by
  hand.
