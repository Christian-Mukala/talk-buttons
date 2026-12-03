// Practice: "Find it".
// The phone says "Find <label>" and shows a few photos.
//
// Learning model (see README):
//  - Errorless at first: the right photo glows straight away.
//  - The glow is delayed, then fainter, then gone, only after a long run of
//    first-try-correct answers FOR THAT BUTTON. A miss steps the help back up.
//  - 2 choices, growing slowly to 3 and then 4 along the same run.
//  - Every button stays in rotation for good; learned buttons are not shown
//    less often (no spaced repetition).
// Each button's run is kept in IndexedDB so it carries over between sessions.
import { prAll, prPut } from "./db.js";
import { shuffle } from "./util.js";

// streak = first-try-correct answers in a row for one button.
// glowDelay: ms before the glow appears (0 = at once, null = no glow unless he misses).
export const STAGES = [
  { min: 0, choices: 2, glowDelay: 0, faint: false },
  { min: 10, choices: 2, glowDelay: 2000, faint: false },
  { min: 20, choices: 3, glowDelay: 3000, faint: false },
  { min: 30, choices: 3, glowDelay: 5000, faint: true },
  { min: 40, choices: 4, glowDelay: 5000, faint: true },
  { min: 50, choices: 4, glowDelay: null, faint: true }
];
export const SESSION_ROUNDS = 25; // about five minutes

export function stageIndex(streak) {
  let i = 0;
  for (let k = 0; k < STAGES.length; k++) if (streak >= STAGES[k].min) i = k;
  return i;
}

export async function openPractice(ctx) {
  const { h, icon, photo, speak, stopSpeaking, log } = ctx;
  const boardNow = ctx.store.board;
  const pool = ((boardNow && boardNow.buttons) || []).filter((b) => b.kind !== "nothere" && (b.label || b.say));

  let alive = true;
  let timers = [];
  const later = (fn, ms) => { const t = setTimeout(() => { if (alive) fn(); }, ms); timers.push(t); return t; };
  const clearTimers = () => { timers.forEach(clearTimeout); timers = []; };
  const close = () => ctx.closeScreen();
  const onClose = () => { alive = false; clearTimers(); stopSpeaking(); };

  const root = h("div", { class: "practice", id: "practice" });
  ctx.openScreen("practice", root, onClose);

  const stopBtn = () => h("button", { type: "button", class: "round", id: "practice-stop", "aria-label": "Stop practice", onclick: close }, icon("cross", 20, 2.4));

  if (pool.length < 2) {
    root.append(h("div", { class: "practice-head" }, stopBtn()),
      h("div", { class: "msg" }, "Practice needs at least 2 buttons on the board."));
    return;
  }

  const records = new Map();
  try {
    for (const r of await prAll()) records.set(r.id, r);
  } catch (e) { /* start fresh */ }
  if (!alive) return;
  const recOf = (id) => {
    if (!records.has(id)) records.set(id, { id, streak: 0, tries: 0, correct: 0 });
    return records.get(id);
  };

  let queue = [];
  let lastTarget = null;
  let rounds = 0;
  let run = 0; // first-try-correct in a row this session (the dots)

  function nextTarget() {
    if (!queue.length) {
      queue = shuffle(pool);
      if (queue.length > 1 && lastTarget && queue[0].id === lastTarget.id) queue.push(queue.shift());
    }
    lastTarget = queue.shift();
    return lastTarget;
  }

  function sessionDone() {
    clearTimers();
    root.replaceChildren(
      h("div", { class: "practice-head" }, stopBtn()),
      h("div", { class: "done-card" }, icon("check", 96, 2.6), h("span", null, "Well done!"),
        h("span", { class: "done-sub" }, `${rounds} found. A few minutes a day is plenty.`)),
      h("button", { type: "button", class: "primary", id: "practice-more", onclick: () => { rounds = 0; round(); } }, "Keep going"),
      h("button", { type: "button", class: "ghost", onclick: close }, "Finish")
    );
  }

  function round() {
    clearTimers();
    if (rounds >= SESSION_ROUNDS) return sessionDone();
    const target = nextTarget();
    const rec = recOf(target.id);
    const stage = STAGES[stageIndex(rec.streak)];
    const count = Math.max(2, Math.min(stage.choices, pool.length, 4));
    const others = shuffle(pool.filter((b) => b.id !== target.id)).slice(0, count - 1);
    const choices = shuffle([target, ...others]);

    let glowing = false;
    let missed = false;
    let finished = false;

    const dots = h("div", { class: "dots", role: "img", "aria-label": `${Math.min(run, 5)} in a row` },
      [0, 1, 2, 3, 4].map((i) => h("span", { class: "dot" + (i < Math.min(run, 5) ? " on" : "") })));
    const msg = h("div", { class: "msg", id: "practice-msg", "aria-live": "polite" }, "Tap a picture");
    const cells = new Map();
    const sayPrompt = () => speak({ text: "Find " + (target.label || target.say) });

    const showGlow = (strong) => {
      glowing = true;
      const cell = cells.get(target.id);
      if (cell) cell.classList.add("glow", strong || !stage.faint ? "strong" : "faint");
    };

    const pick = (b) => {
      if (finished) return;
      const correct = b.id === target.id;
      log("practice", { target_id: target.id, chosen_id: b.id, correct, choices: choices.length, helped: glowing });
      rec.tries++;
      if (correct) {
        finished = true;
        clearTimers();
        rec.correct++;
        if (!missed) { rec.streak++; run++; }
        prPut(rec).catch(() => {});
        rounds++;
        for (const [id, cell] of cells) {
          cell.classList.remove("glow", "strong", "faint");
          cell.classList.toggle("right", id === target.id);
          cell.disabled = true;
        }
        msg.className = "msg good";
        msg.textContent = `Yes! "${target.say || target.label}"`;
        speak({ audio: target.audio, text: target.say || target.label }).then(() => later(round, 700));
      } else {
        if (!missed) {
          // First miss this round: step the help back up for this button.
          missed = true;
          run = 0;
          const idx = stageIndex(rec.streak);
          rec.streak = STAGES[Math.max(0, idx - 1)].min;
        }
        prPut(rec).catch(() => {});
        cells.get(b.id).classList.add("wrong");
        showGlow(true);
        msg.className = "msg again";
        msg.textContent = "Try again. It glows to help.";
        sayPrompt();
      }
    };

    const grid = h("div", { class: "choices n" + choices.length, id: "practice-choices" });
    for (const b of choices) {
      const cell = h("button", {
        type: "button", class: "choice", "data-id": b.id, "aria-label": b.label || b.say,
        onclick: () => pick(b)
      }, photo(b), h("span", { class: "lbl" }, b.label || ""));
      cells.set(b.id, cell);
      grid.append(cell);
    }

    root.replaceChildren(
      h("div", { class: "practice-head" }, stopBtn(), dots),
      h("button", { type: "button", class: "prompt", id: "practice-prompt", "aria-label": "Hear it again", onclick: sayPrompt },
        h("span", { class: "prompt-icon" }, icon("speaker", 30, 2.2)),
        h("span", { class: "prompt-text" },
          h("span", { class: "prompt-sub" }, "The phone says out loud"),
          h("span", { class: "prompt-words" }, `"Find ${target.label || target.say}"`))),
      grid,
      msg,
      h("p", { class: "fineprint center" }, "It glows to help at first. More choices come as he gets them right. Every try is logged.")
    );

    sayPrompt();
    if (stage.glowDelay === 0) showGlow(false);
    else if (stage.glowDelay !== null) later(() => { if (!finished) showGlow(false); }, stage.glowDelay);
  }

  round();
}
