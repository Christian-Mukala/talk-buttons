// Admin screens (shown only when /api/ping says role "admin"):
// the button editor and the "His week" page (numbers, notes, voice, pairing).
import { api } from "./api.js";
import { abs, mediaUrl } from "./media.js";

const MAX_PHOTO_PX = 720;
const GOAL = 100; // independent taps before a button counts as familiar

// ---------------------------------------------------------------- photo

/** Read a camera / library photo and shrink it to a JPEG data URL (longest side 720 px). */
export async function fileToJpegDataUrl(file, maxPx = MAX_PHOTO_PX) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    if (img.decode) await img.decode();
    else await new Promise((ok, bad) => { img.onload = ok; img.onerror = bad; });
    const scale = Math.min(1, maxPx / Math.max(img.naturalWidth, img.naturalHeight));
    const w = Math.max(1, Math.round(img.naturalWidth * scale));
    const hgt = Math.max(1, Math.round(img.naturalHeight * scale));
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = hgt;
    const g = canvas.getContext("2d");
    g.fillStyle = "#ffffff"; // JPEG has no transparency
    g.fillRect(0, 0, w, hgt);
    g.drawImage(img, 0, 0, w, hgt);
    return canvas.toDataURL("image/jpeg", 0.85);
  } finally {
    URL.revokeObjectURL(url);
  }
}

// ---------------------------------------------------------------- editor

function spotName(slot, cols) {
  const row = Math.floor(slot / cols) + 1;
  const col = slot % cols;
  const where = cols === 3 ? ["left", "middle", "right"][col] : ["left", "right"][col];
  return `Row ${row} · ${where}`;
}

export function openEditor(ctx, button, defaults = {}) {
  const { h, icon, toast } = ctx;
  const board = ctx.store.board;
  const tabs = board.tabs;
  const navTabs = tabs.filter((t) => t.in_nav);
  const homeId = (navTabs.find((t) => t.id === "home") || navTabs[0] || tabs[0] || {}).id;
  const isNew = !button;
  const draft = {
    id: button ? button.id : undefined,
    tab: button ? button.tab : (defaults.tab || homeId),
    slot: button ? button.slot : (defaults.slot ?? 0),
    label: button ? button.label || "" : "",
    say: button ? button.say || "" : "",
    urgent: button ? !!button.urgent : false,
    opens: button ? button.opens || "" : "",
    kind: button ? button.kind || "phrase" : (defaults.kind || "phrase"),
    image_data: undefined
  };
  let busy = false;

  // ---- photo
  const preview = h("div", { class: "edit-photo", id: "edit-photo" });
  const drawPreview = () => {
    preview.replaceChildren();
    const src = draft.image_data || (button && button.img ? (mediaUrl(button.img) || abs(button.img)) : "");
    if (src) preview.append(h("img", { src, alt: "Current picture" }));
    else preview.append(icon("picture", 44));
  };
  drawPreview();
  const onFile = async (input) => {
    const file = input.files && input.files[0];
    input.value = "";
    if (!file) return;
    try {
      draft.image_data = await fileToJpegDataUrl(file);
      drawPreview();
    } catch (e) {
      toast("Could not read that photo. Try another one.");
    }
  };
  const camInput = h("input", { type: "file", accept: "image/*", capture: "environment", class: "visually-hidden", id: "edit-file-camera", tabindex: "-1", "aria-hidden": "true" });
  const libInput = h("input", { type: "file", accept: "image/*", class: "visually-hidden", id: "edit-file-library", tabindex: "-1", "aria-hidden": "true" });
  camInput.addEventListener("change", () => onFile(camInput));
  libInput.addEventListener("change", () => onFile(libInput));

  // ---- text
  const sayInput = h("input", { type: "text", class: "field", id: "edit-say", value: draft.say, maxlength: "200", autocomplete: "off", enterkeyhint: "done" });
  const labelInput = h("input", { type: "text", class: "field", id: "edit-label", value: draft.label, maxlength: "40", autocomplete: "off", enterkeyhint: "done" });

  // ---- tab / spot / opens / kind
  const tabSelect = h("select", { class: "field", id: "edit-tab" },
    tabs.map((t) => h("option", { value: t.id, selected: t.id === draft.tab }, t.name)));
  const slotSelect = h("select", { class: "field", id: "edit-slot" });
  const occupantOf = (tabId, slot) => board.buttons.find((b) => b.tab === tabId && b.slot === slot && b.id !== draft.id);
  const fillSlots = () => {
    const tabId = tabSelect.value;
    const cols = tabId === homeId ? 3 : 2;
    const used = board.buttons.filter((b) => b.tab === tabId && b.id !== draft.id).map((b) => b.slot).filter(Number.isInteger);
    const top = Math.max(-1, draft.slot, ...used) + 1;
    slotSelect.replaceChildren();
    for (let s = 0; s <= Math.min(top, 59); s++) {
      const there = occupantOf(tabId, s);
      slotSelect.append(h("option", { value: String(s), selected: s === draft.slot },
        spotName(s, cols) + (there ? ` · swap with ${there.label || "button"}` : "")));
    }
    if (![...slotSelect.options].some((o) => o.selected)) slotSelect.selectedIndex = slotSelect.options.length - 1;
  };
  fillSlots();
  tabSelect.addEventListener("change", () => {
    // Moving to another tab: suggest its first free spot.
    const used = new Set(board.buttons.filter((b) => b.tab === tabSelect.value && b.id !== draft.id).map((b) => b.slot));
    let s = 0;
    while (used.has(s)) s++;
    draft.slot = s;
    fillSlots();
  });
  slotSelect.addEventListener("change", () => { draft.slot = Number(slotSelect.value); });

  const opensSelect = h("select", { class: "field", id: "edit-opens" },
    h("option", { value: "", selected: !draft.opens }, "Nothing, stays here"),
    tabs.map((t) => h("option", { value: t.id, selected: t.id === draft.opens }, "Opens " + t.name)));
  const kindSelect = h("select", { class: "field", id: "edit-kind" },
    [["phrase", "Normal button"], ["nothere", "“Not here” button"], ["bodypart", "Body part"]]
      .map(([v, name]) => h("option", { value: v, selected: v === draft.kind }, name)));
  const urgentBox = h("input", { type: "checkbox", id: "edit-urgent", checked: draft.urgent });

  const collect = () => {
    const say = sayInput.value.trim();
    const label = labelInput.value.trim() || say;
    const body = {
      tab: tabSelect.value,
      slot: Number(slotSelect.value),
      label,
      say: say || label,
      urgent: urgentBox.checked,
      opens: opensSelect.value,
      kind: kindSelect.value
    };
    if (draft.id) body.id = draft.id;
    if (draft.image_data) body.image_data = draft.image_data;
    return body;
  };

  const hear = async () => {
    const text = sayInput.value.trim() || labelInput.value.trim();
    if (!text) return toast("Type what it should say first.");
    try {
      const res = await api("/api/tts-preview", { method: "POST", body: { text } });
      await ctx.speak({ audio: res && res.audio, text, direct: true });
    } catch (e) {
      toast("Could not make the preview: " + e.message);
    }
  };

  const saveBtn = h("button", { type: "button", class: "primary", id: "edit-save" }, "Save · shows on his phone");
  const setBusy = (on) => { busy = on; saveBtn.disabled = on; saveBtn.textContent = on ? "Saving…" : "Save · shows on his phone"; };

  const save = async () => {
    if (busy) return;
    const body = collect();
    if (!body.say) return toast("Type what it should say.");
    setBusy(true);
    try {
      // If the chosen spot is taken, the two buttons trade places.
      const other = occupantOf(body.tab, body.slot);
      const saved = await api("/api/buttons", { method: "POST", body });
      if (other) {
        let freed;
        if (button && button.tab === body.tab) freed = button.slot;
        else {
          const used = new Set(board.buttons.filter((b) => b.tab === body.tab).map((b) => b.slot));
          used.add(body.slot);
          freed = 0;
          while (used.has(freed)) freed++;
        }
        await api("/api/buttons", {
          method: "POST",
          body: { id: other.id, tab: other.tab, slot: freed, label: other.label, say: other.say, urgent: !!other.urgent, opens: other.opens || "", kind: other.kind || "phrase" }
        });
      }
      await ctx.refresh();
      ctx.closeScreen();
      toast(saved && saved.label ? `Saved “${saved.label}”. His phone picks it up within 5 minutes.` : "Saved.");
    } catch (e) {
      setBusy(false);
      toast(e.status === 0 ? "No connection. Nothing was saved." : "Could not save: " + e.message, 5000);
    }
  };
  saveBtn.addEventListener("click", save);

  let armed = false;
  const removeBtn = h("button", { type: "button", class: "danger-link", id: "edit-remove" }, "Remove button");
  removeBtn.addEventListener("click", async () => {
    if (busy) return;
    if (!armed) {
      armed = true;
      removeBtn.textContent = "Tap again to remove it for good";
      setTimeout(() => { armed = false; removeBtn.textContent = "Remove button"; }, 4000);
      return;
    }
    setBusy(true);
    try {
      await api("/api/buttons/" + encodeURIComponent(draft.id), { method: "DELETE" });
      await ctx.refresh();
      ctx.closeScreen();
      toast("Removed.");
    } catch (e) {
      setBusy(false);
      toast(e.status === 0 ? "No connection. Nothing was removed." : "Could not remove: " + e.message, 5000);
    }
  });

  const field = (label, control) => h("label", { class: "form-row" }, label, control);
  const node = h("div", { class: "page editor", id: "editor" },
    h("div", { class: "page-head" },
      h("button", { type: "button", class: "round", id: "edit-back", "aria-label": "Back", onclick: () => ctx.closeScreen() }, icon("back", 20, 2.4)),
      h("span", { class: "page-title" }, isNew ? "New button" : "Edit button"),
      h("span", { class: "tag" }, "ADMIN")),
    h("div", { class: "photo-row" },
      preview,
      h("div", { class: "photo-actions" },
        h("button", { type: "button", class: "soft", id: "edit-camera", onclick: () => camInput.click() }, "Take a photo"),
        h("button", { type: "button", class: "soft", id: "edit-library", onclick: () => libInput.click() }, "Pick from photos"),
        camInput, libInput)),
    field("What it says out loud", sayInput),
    field("Small label under the picture", labelInput),
    h("div", { class: "two" }, field("Tab", tabSelect), field("Spot on the grid", slotSelect)),
    h("div", { class: "two" }, field("After it speaks", opensSelect), field("Type", kindSelect)),
    h("label", { class: "toggle-row" },
      h("span", { class: "toggle-text" }, "Ping me when he presses it",
        h("span", { class: "toggle-sub" }, "Slack DM. Not a safety system.")),
      urgentBox),
    h("button", { type: "button", class: "outline", id: "edit-hear", onclick: hear }, icon("speaker", 18), "Hear it in his voice"),
    saveBtn,
    isNew ? null : removeBtn
  );
  ctx.openScreen("editor", node);
}

// ---------------------------------------------------------------- his week

function dayDate(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || "");
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
}

export function openStats(ctx) {
  const { h, icon, toast } = ctx;
  let days = 7;
  let who = "him"; // "him" = his phone; "test" = taps made on admin phones (testing)
  let alive = true;
  let previewAudio = null;

  const statsBox = h("div", { class: "stack", id: "stats-body" });
  const notesBox = h("div", { class: "stack", id: "notes-body" });
  const voiceBox = h("div", { class: "stack", id: "voice-body" });
  const pairBox = h("div", { class: "stack", id: "pair-body" });
  const chips = h("div", { class: "chips" });

  const cardBox = (title, ...kids) => h("section", { class: "box" }, title ? h("h2", { class: "box-title" }, title) : null, kids);
  const tabName = (id) => {
    const t = (ctx.store.board.tabs || []).find((x) => x.id === id);
    return t ? t.name : id;
  };

  const drawChips = () => {
    const chip = (on, label, go) => h("button", {
      type: "button", class: "chip" + (on ? " on" : ""), "aria-pressed": on ? "true" : "false",
      onclick: () => { go(); drawChips(); loadStats(); }
    }, label);
    chips.replaceChildren(
      chip(who === "him", "Him", () => { who = "him"; }),
      chip(who === "test", "My testing", () => { who = "test"; }),
      ...[7, 28].map((n) => chip(n === days, `${n} days`, () => { days = n; })));
  };

  async function loadStats() {
    statsBox.replaceChildren(h("p", { class: "muted" }, "Loading the numbers…"));
    let s;
    try {
      s = await api("/api/stats?days=" + days + (who === "test" ? "&who=test" : ""));
    } catch (e) {
      if (alive) statsBox.replaceChildren(h("p", { class: "muted", id: "stats-error" }, e.status === 0 ? "No connection. The numbers live on the server." : "Could not load: " + e.message));
      return;
    }
    if (!alive) return;
    const list = (x) => (Array.isArray(x) ? x : []);
    const dayRows = list(s.days);
    const sum = (k) => dayRows.reduce((n, d) => n + (Number(d[k]) || 0), 0);
    const answered = sum("answered"), unanswered = sum("unanswered"), unknown = sum("unknown");
    const used = dayRows.filter((d) => (d.taps || 0) > 0).length;

    // v1 has no microphone, so "answered" stays 0 until listening exists.
    const kpis = answered + unanswered > 0
      ? [[answered, "talks someone answered"], [unanswered, "went unanswered"], [`${used}/${dayRows.length}`, "days he used it"]]
      : [[sum("convs"), "talks (conversations)"], [sum("taps"), "button taps"], [`${used}/${dayRows.length}`, "days he used it"]];
    const kpiRow = h("div", { class: "kpis", id: "kpis" }, kpis.map(([v, l]) =>
      h("div", { class: "kpi" }, h("span", { class: "kpi-v" }, String(v)), h("span", { class: "kpi-l" }, l))));

    const maxDay = Math.max(1, ...dayRows.map((d) => (d.answered || 0) + (d.unanswered || 0) + (d.unknown || 0)));
    const px = (n) => Math.round(((n || 0) / maxDay) * 72) + "px";
    const bars = h("div", { class: "days", style: { gridTemplateColumns: `repeat(${Math.max(1, dayRows.length)}, minmax(0, 1fr))` } },
      dayRows.map((d) => h("div", {
        class: "day", role: "img",
        "aria-label": `${d.date}: ${d.convs || 0} talks, ${d.taps || 0} taps, ${d.repeats || 0} repeats`
      },
      h("div", { class: "seg unanswered", style: { height: px(d.unanswered) } }),
      h("div", { class: "seg unknown", style: { height: px(d.unknown) } }),
      h("div", { class: "seg answered", style: { height: px(d.answered) } }))));
    const letters = dayRows.length <= 7
      ? h("div", { class: "day-letters", style: { gridTemplateColumns: `repeat(${Math.max(1, dayRows.length)}, minmax(0, 1fr))` } },
        dayRows.map((d) => { const dt = dayDate(d.date); return h("span", null, dt ? "SMTWTFS"[dt.getDay()] : ""); }))
      : h("div", { class: "day-range" }, h("span", null, (dayRows[0] || {}).date || ""), h("span", null, (dayRows[dayRows.length - 1] || {}).date || ""));
    const talks = cardBox(null,
      h("div", { class: "box-head" }, h("span", { class: "box-title" }, "Talks per day"),
        h("span", { class: "legend" },
          h("i", { class: "sw answered" }), "answered ", h("i", { class: "sw unanswered" }), "unanswered ", h("i", { class: "sw unknown" }), "not known")),
      bars, letters,
      unknown > 0 && answered + unanswered === 0
        ? h("p", { class: "muted small" }, "This version cannot hear replies yet, so every talk shows as “not known”.") : null,
      h("p", { class: "muted small" }, `Tapped again while waiting: ${sum("repeats")}×`));

    const top = list(s.top).slice(0, 6);
    const topMax = Math.max(1, ...top.map((t) => t.count || 0));
    const topBox = cardBox("Most pressed", top.length ? top.map((t) => h("div", { class: "bar-row" },
      h("span", { class: "bar-name" }, t.label || t.button_id),
      h("span", { class: "bar-track" }, h("span", { class: "bar-fill purple", style: { width: Math.round(((t.count || 0) / topMax) * 100) + "%" } })),
      h("span", { class: "bar-n" }, String(t.count || 0)))) : h("p", { class: "muted" }, "No taps yet."));

    const progress = list(s.progress).slice().sort((a, b) => (b.independent || 0) - (a.independent || 0));
    const progBox = cardBox(`Toward ${GOAL} taps on his own`,
      h("p", { class: "muted small" }, `A button is familiar after about ${GOAL} taps he made himself. “Shown” = tapped in Teach mode. “Helped” = practice with the glow.`),
      progress.length ? progress.map((p) => {
        const n = p.independent || 0;
        return h("div", { class: "prog", "data-button": p.button_id },
          h("div", { class: "prog-head" },
            h("span", { class: "prog-name" }, p.label || p.button_id),
            h("span", { class: "prog-n" + (n >= GOAL ? " done" : "") }, n >= GOAL ? `Familiar · ${n}` : `${n} / ${GOAL}`)),
          h("span", { class: "bar-track", role: "progressbar", "aria-valuemin": "0", "aria-valuemax": String(GOAL), "aria-valuenow": String(Math.min(n, GOAL)), "aria-label": `${p.label || p.button_id}: ${n} of ${GOAL}` },
            h("span", { class: "bar-fill teal" + (n >= GOAL ? " full" : ""), style: { width: Math.min(100, Math.round((n / GOAL) * 100)) + "%" } })),
          h("span", { class: "prog-sub" }, `shown ${p.modeled || 0} · helped ${p.helped || 0}`));
      }) : h("p", { class: "muted" }, "Nothing counted yet."));
    progBox.id = "progress";

    const tips = [];
    for (const n of list(s.not_here)) {
      if ((n.count || 0) > 0) tips.push(["question", "amber", `“Not here” pressed ${n.count}× on ${tabName(n.tab)}. Add a button there?`]);
    }
    const unused = list(s.unused);
    if (unused.length) tips.push(["clock", "grey", `Not used lately: ${unused.slice(0, 6).map((u) => u.label || u.button_id).join(", ")}${unused.length > 6 ? "…" : ""}. New picture?`]);
    for (const p of list(s.practice).slice(0, 6)) {
      if ((p.tries || 0) > 0) tips.push(["check", "teal", `Practice: ${p.label || p.button_id} ${p.first_try_correct || 0}/${p.tries} right first try.`]);
    }
    const tipsBox = cardBox("Try changing these", tips.length
      ? tips.map(([ic, tone, text]) => h("div", { class: "tip" }, h("span", { class: "tip-icon " + tone }, icon(ic, 16)), h("span", null, text)))
      : h("p", { class: "muted" }, "Nothing to suggest yet."));
    tipsBox.id = "tips";

    const errors = list(s.errors).slice(0, 8);
    const errBox = errors.length ? cardBox("App errors", errors.map((e) =>
      h("div", { class: "err" }, h("span", { class: "err-t" }, `${(e.t || "").replace("T", " ").slice(0, 16)} · v${e.version || "?"}`), h("span", null, e.message || "")))) : null;

    const testNote = who === "test"
      ? h("p", { class: "muted small", id: "test-note" }, "Showing taps made on admin phones (your testing). These never count toward his numbers.") : null;
    // My testing: the conversation as a script (what was tapped, what was heard).
    let scriptBox = null;
    if (who === "test") {
      const lines = list(s.script);
      const time = (t) => { const d = new Date(t); return isNaN(d) ? "" : d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" }); };
      const KIND = { yesno: "yes/no question", choice: "this-or-that", who: "who question", open: "open question", reply: "a reply" };
      scriptBox = cardBox("Conversation log", lines.length ? lines.map((l) => {
        let text;
        if (l.type === "heard") text = h("span", null, "Heard: ", h("b", null, l.text ? `“${l.text}”` : "(words not kept)"), h("span", { class: "muted small" }, ` → ${KIND[l.kind] || l.kind}`));
        else if (l.type === "unanswered") text = h("span", { class: "muted" }, "…no reply heard");
        else if (l.type === "conv_end") text = h("span", { class: "muted" }, "— talk ended —");
        else text = h("span", null, "Tapped ", h("b", null, l.label || l.type));
        return h("div", { class: "err" }, h("span", { class: "err-t" }, time(l.t)), text);
      }) : h("p", { class: "muted" }, "No test talks yet. Words are kept only for admin phones."));
      scriptBox.id = "script";
    }
    statsBox.replaceChildren(...(testNote ? [testNote] : []), ...(scriptBox ? [scriptBox] : []), kpiRow, talks, topBox, progBox, tipsBox, ...(errBox ? [errBox] : []));
  }

  async function loadNotes() {
    const area = h("textarea", { class: "field notes", id: "notes-text", rows: "4", placeholder: "e.g. struggled to say he was tired" });
    const saveBtn = h("button", { type: "button", class: "soft", id: "notes-save" }, "Save notes");
    const history = h("div", { class: "stack" });
    let appendMode = false;
    const show = (res) => {
      history.replaceChildren();
      // Either one editable text ({"text": "..."}) or a list of dated notes.
      const items = Array.isArray(res) ? res : (res && Array.isArray(res.notes) ? res.notes : null);
      if (items) {
        appendMode = true;
        area.value = "";
        for (const n of items.slice(-10).reverse()) {
          history.append(h("div", { class: "note selectable" },
            h("span", { class: "err-t" }, String(n.t || n.created || n.date || "").replace("T", " ").slice(0, 16)),
            h("span", null, n.text || "")));
        }
      } else {
        appendMode = false;
        area.value = (res && typeof res.text === "string") ? res.text : "";
      }
    };
    saveBtn.addEventListener("click", async () => {
      const text = area.value.trim();
      if (appendMode && !text) return;
      saveBtn.disabled = true;
      try {
        const res = await api("/api/notes", { method: "POST", body: { text } });
        if (appendMode) show(await api("/api/notes").catch(() => res));
        toast("Notes saved.");
      } catch (e) {
        toast(e.status === 0 ? "No connection. Notes not saved." : "Could not save notes: " + e.message);
      } finally {
        saveBtn.disabled = false;
      }
    });
    notesBox.replaceChildren(cardBox("Your notes from the weekend", area, saveBtn, history));
    try {
      const res = await api("/api/notes");
      if (alive) show(res);
    } catch (e) { /* box stays empty and usable */ }
  }

  async function loadVoices() {
    const body = h("div", { class: "stack" }, h("p", { class: "muted" }, "Loading voices…"));
    const settings = ctx.store.board.settings || {};
    const waitInput = h("input", { type: "number", class: "field", id: "set-wait", min: "3", max: "60", inputmode: "numeric", value: settings.wait_seconds ?? 10 });
    const quietInput = h("input", { type: "number", class: "field", id: "set-quiet", min: "5", max: "120", inputmode: "numeric", value: settings.quiet_end_seconds ?? 15 });
    const saveTiming = h("button", { type: "button", class: "soft", id: "set-save" }, "Save timing");
    saveTiming.addEventListener("click", async () => {
      const w = Number(waitInput.value), q = Number(quietInput.value);
      if (!(w >= 1 && q >= 1)) return toast("Use whole seconds.");
      try {
        await api("/api/settings", { method: "POST", body: { wait_seconds: w, quiet_end_seconds: q } });
        await ctx.refresh();
        toast("Timing saved.");
      } catch (e) {
        toast("Could not save: " + e.message);
      }
    });
    voiceBox.replaceChildren(
      cardBox("His voice", body),
      cardBox("Timing",
        h("div", { class: "two" },
          h("label", { class: "form-row" }, "Waiting bar (seconds)", waitInput),
          h("label", { class: "form-row" }, "Talk ends after quiet (seconds)", quietInput)),
        saveTiming));

    const draw = (voices, current) => {
      if (!voices.length) return drawKeyForm();
      body.replaceChildren(...voices.map((v) => {
        const on = v.voice_id === current;
        return h("div", { class: "voice" + (on ? " on" : ""), "data-voice": v.voice_id },
          h("span", { class: "voice-name" }, v.name || v.voice_id,
            v.gender ? h("span", { class: "muted small" }, " · " + (v.gender === "male" ? "man" : v.gender === "female" ? "woman" : v.gender)) : null,
            on ? h("span", { class: "tag small" }, "IN USE") : null),
          v.preview_url ? h("button", {
            type: "button", class: "soft slim", "aria-label": `Hear ${v.name || "voice"}`,
            onclick: () => {
              try {
                ctx.stopSpeaking();
                if (previewAudio) previewAudio.pause();
                previewAudio = new Audio(v.preview_url);
                previewAudio.play().catch(() => toast("Could not play the sample."));
              } catch (e) { toast("Could not play the sample."); }
            }
          }, icon("speaker", 16), "Hear") : null,
          on ? null : h("button", {
            type: "button", class: "soft slim use", "aria-label": `Use ${v.name || "voice"}`,
            onclick: async (ev) => {
              ev.currentTarget.disabled = true;
              try {
                const next = await api("/api/settings", { method: "POST", body: { voice_id: v.voice_id, voice_name: v.name || "" } });
                await ctx.refresh();
                draw(voices, (next && next.voice_id) || v.voice_id);
                toast("Voice changed. The server is re-making the audio; his phone follows on its own.", 5000);
              } catch (e) {
                ev.currentTarget.disabled = false;
                toast("Could not change the voice: " + e.message);
              }
            }
          }, "Use"));
      }));
    };
    // No ElevenLabs key on the mini yet: paste it here once. It is checked with
    // ElevenLabs and saved only on the mini (never in the app or on GitHub).
    function drawKeyForm() {
      const keyInput = h("input", { type: "password", class: "field", id: "el-key", autocomplete: "off", placeholder: "ElevenLabs API key" });
      const saveKey = h("button", { type: "button", class: "soft", id: "el-save" }, "Save key");
      saveKey.addEventListener("click", async () => {
        const key = keyInput.value.trim();
        if (!key) return toast("Paste the key first.");
        saveKey.disabled = true;
        try {
          await api("/api/settings", { method: "POST", body: { elevenlabs_key: key } });
          keyInput.value = "";
          toast("Key saved on the mini. Making his voice for every button now; it takes a minute or two.", 6000);
          setTimeout(() => { ctx.refresh().catch(() => {}); }, 60000);
          const voices = await api("/api/voices");
          draw(Array.isArray(voices) ? voices : [], (ctx.store.board.settings || {}).voice_id);
        } catch (e) {
          saveKey.disabled = false;
          toast(e.status === 0 ? "No connection." : "Key not saved: " + e.message, 6000);
        }
      });
      body.replaceChildren(
        h("p", { class: "muted" }, "Buttons use the phone's own voice until the ElevenLabs key is on the mini. Paste it once (elevenlabs.io → Developers → API keys). It is saved on the mini only."),
        keyInput, saveKey);
    }
    try {
      const voices = await api("/api/voices");
      if (alive) draw(Array.isArray(voices) ? voices : [], settings.voice_id);
    } catch (e) {
      if (alive) body.replaceChildren(h("p", { class: "muted" }, e.status === 0 ? "No connection." : "Could not load voices: " + e.message));
    }
  }

  function drawPairing() {
    const nameInput = h("input", { type: "text", class: "field", id: "pair-name", maxlength: "60", placeholder: "e.g. His iPhone", autocomplete: "off" });
    const roleSelect = h("select", { class: "field", id: "pair-role" },
      h("option", { value: "device" }, "His phone (buttons only)"),
      h("option", { value: "admin" }, "Admin (can edit)"));
    const out = h("div", { class: "stack", id: "pair-out" });
    const make = h("button", { type: "button", class: "soft", id: "pair-make" }, icon("link", 16), "Make a pairing link");
    make.addEventListener("click", async () => {
      const name = nameInput.value.trim();
      if (!name) return toast("Give the phone a name first.");
      make.disabled = true;
      try {
        const res = await api("/api/devices", { method: "POST", body: { name, role: roleSelect.value } });
        const url = (res && res.pair_url) || "";
        const box = h("input", { type: "text", class: "field selectable", id: "pair-url", readonly: true, value: url, "aria-label": "Pairing link" });
        box.addEventListener("focus", () => box.select());
        const copy = h("button", {
          type: "button", class: "soft slim", onclick: async () => {
            try { await navigator.clipboard.writeText(url); toast("Link copied."); }
            catch (e) { box.focus(); box.select(); toast("Press and hold the link to copy it."); }
          }
        }, "Copy");
        const share = navigator.share ? h("button", {
          type: "button", class: "soft slim", onclick: () => navigator.share({ title: "Talk Buttons pairing link", url }).catch(() => {})
        }, "Share") : null;
        out.replaceChildren(box, h("div", { class: "row" }, copy, share),
          h("p", { class: "muted small" }, "Anyone with this link can use the app as that phone, so send it privately. On an iPhone: add the app to the Home Screen first, open it from there, and paste the link into the “Not set up yet” screen."));
      } catch (e) {
        toast(e.status === 0 ? "No connection." : "Could not make the link: " + e.message);
      } finally {
        make.disabled = false;
      }
    });
    pairBox.replaceChildren(cardBox("Pair a phone",
      h("label", { class: "form-row" }, "Name of the phone", nameInput),
      h("label", { class: "form-row" }, "What it can do", roleSelect),
      make, out));
  }

  const node = h("div", { class: "page stats", id: "stats" },
    h("div", { class: "page-head" },
      h("button", { type: "button", class: "round", id: "stats-back", "aria-label": "Back", onclick: () => ctx.closeScreen() }, icon("back", 20, 2.4)),
      h("span", { class: "page-title" }, "His week"),
      h("span", { class: "tag" }, "ADMIN")),
    chips, statsBox, notesBox, voiceBox, pairBox,
    h("p", { class: "fineprint center" }, "App version " + ctx.version));
  ctx.openScreen("stats", node, () => {
    alive = false;
    if (previewAudio) previewAudio.pause();
  });

  drawChips();
  loadStats();
  loadNotes();
  loadVoices();
  drawPairing();
}
