// Small DOM helpers. All server content goes through textContent / attributes,
// never innerHTML, so board text can not inject markup.

const SVG_NS = "http://www.w3.org/2000/svg";

/** h("button", {class:"x", onclick: fn, "aria-label":"..."}, child, "text") */
export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined || v === false) continue;
      if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
      else if (k === "class") el.className = v;
      else if (k === "style" && typeof v === "object") Object.assign(el.style, v);
      else if (k === "value" || k === "checked" || k === "disabled" || k === "selected") el[k] = v;
      else el.setAttribute(k, v === true ? "" : String(v));
    }
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    if (Array.isArray(c)) append(el, c);
    else el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

export function clear(el) {
  while (el.firstChild) el.removeChild(el.firstChild);
  return el;
}

// Line icons (24x24 viewBox, stroked), same drawing style as the mockup.
export const ICONS = {
  home: "M3 11l9-8 9 8 M5 9.5V21h14V9.5",
  food: "M7 3v8 M5 3v5a2 2 0 0 0 4 0V3 M7 11v10 M17 3c-2 1-3 4-3 7h3v11",
  people: "M9 11a4 4 0 1 0 0-8a4 4 0 0 0 0 8z M2 21a7 7 0 0 1 14 0 M17 4a3.5 3.5 0 0 1 0 7 M22 21a6 6 0 0 0-4-5.7",
  places: "M12 21s-7-6.2-7-11.5a7 7 0 0 1 14 0C19 14.8 12 21 12 21z M12 12a2.5 2.5 0 1 0 0-5a2.5 2.5 0 0 0 0 5z",
  chat: "M4 5h16v11H9l-5 4z",
  body: "M12 7a2.5 2.5 0 1 0 0-5a2.5 2.5 0 0 0 0 5z M5 10h14 M12 10v6 M12 16l-4 6 M12 16l4 6",
  star: "M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.5l6.1-.9z",
  heart: "M12 20s-7-4.5-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.5-7 10-7 10z",
  question: "M12 2a10 10 0 1 0 0 20a10 10 0 1 0 0-20z M9 9a3 3 0 1 1 4 2.8c-.6.3-1 .9-1 1.6V15 M12 18.5h.01",
  person: "M12 12a4.5 4.5 0 1 0 0-9a4.5 4.5 0 0 0 0 9z M3.5 21a8.5 8.5 0 0 1 17 0",
  picture: "M4 5h16v14H4z M4 16l5-5 4 4 3-3 4 4 M15.5 9.5h.01",
  check: "M5 12l5 5L20 7",
  cross: "M6 6l12 12 M18 6L6 18",
  back: "M15 5l-7 7 7 7",
  again: "M3 12a9 9 0 1 0 3-6.7 M3 4v5h5",
  speaker: "M11 5L6 9H3v6h3l5 4z M15.5 8.5a5 5 0 0 1 0 7 M18.5 5.5a9 9 0 0 1 0 13",
  grid: "M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z",
  pencil: "M4 20h4L19 9l-4-4L4 16z M13.5 6.5l4 4",
  plus: "M12 5v14 M5 12h14",
  chart: "M4 20V10 M10 20V4 M16 20v-7 M22 20H2",
  clock: "M12 2a10 10 0 1 0 0 20a10 10 0 1 0 0-20z M12 7v5l3 2",
  mic: "M12 3a3 3 0 0 1 3 3v6a3 3 0 0 1-6 0V6a3 3 0 0 1 3-3z M19 11a7 7 0 0 1-14 0 M12 18v3",
  teach: "M8 11V5.5a1.5 1.5 0 0 1 3 0V10 M11 10V4a1.5 1.5 0 0 1 3 0v6 M14 10V5.5a1.5 1.5 0 0 1 3 0V13 M17 9.5a1.5 1.5 0 0 1 3 0V14a7 7 0 0 1-7 7h-1a6 6 0 0 1-5-3l-2.5-4a1.5 1.5 0 0 1 2.5-1.6L8 14",
  link: "M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1 M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"
};

export function icon(name, size = 24, strokeWidth = 2) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("width", size);
  svg.setAttribute("height", size);
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", strokeWidth);
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", ICONS[name] || ICONS.star);
  svg.append(path);
  return svg;
}

export function svgEl(tag, attrs) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs || {})) el.setAttribute(k, v);
  return el;
}

export function uuid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const x = [...b].map((n) => n.toString(16).padStart(2, "0")).join("");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

export function shuffle(list) {
  const a = list.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/**
 * After a long press opens something, the finger is still down. Lifting it
 * makes the browser send a click, which may land on whatever just opened
 * (and close it again). This swallows that one click.
 */
function swallowNextClick() {
  const stop = (e) => {
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    done();
  };
  const done = () => {
    window.removeEventListener("click", stop, true);
    window.removeEventListener("pointerup", onUp, true);
    window.removeEventListener("pointercancel", onUp, true);
    window.removeEventListener("pointerdown", done, true);
  };
  const onUp = () => setTimeout(done, 400); // the click follows the release at once, if at all
  window.addEventListener("click", stop, true);
  window.addEventListener("pointerup", onUp, true);
  window.addEventListener("pointercancel", onUp, true);
  // A brand-new touch means the long press is over.
  setTimeout(() => window.addEventListener("pointerdown", done, true), 0);
}

/**
 * Long press. Calls onLong after `ms` of holding still. The click that follows
 * the release is swallowed, so a long press never also counts as a tap.
 */
export function onLongPress(el, ms, onLong) {
  let timer = null;
  let sx = 0, sy = 0;
  const cancel = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    el.classList.remove("holding");
  };
  el.addEventListener("pointerdown", (e) => {
    sx = e.clientX; sy = e.clientY;
    cancel();
    el.style.setProperty("--hold-ms", ms + "ms");
    el.classList.add("holding");
    timer = setTimeout(() => {
      cancel();
      swallowNextClick();
      onLong(e);
    }, ms);
  });
  el.addEventListener("pointermove", (e) => {
    if (timer && Math.hypot(e.clientX - sx, e.clientY - sy) > 12) cancel();
  });
  for (const type of ["pointerup", "pointercancel", "pointerleave"]) el.addEventListener(type, cancel);
}
