// Gewicht Wolke: the UI around engine.js. The layout is computed in fixed layout units
// (text area 1800 tall, as wide as the image's proportions), so the picture is the same
// on every screen and at every export size; the screen shows it scaled.
import { Font, Cloud } from "./engine.js";

const HT = 1800, GRID = 3;
const $ = (id) => document.getElementById(id);
const store = {
  get(k) { try { return localStorage.getItem("wolke." + k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem("wolke." + k, v); } catch {} },
};

const EXAMPLE = `Abizeitbetrug ; 100
Qstall ; 80
Big D King ; 70
Larp ; 60
Königsdisziplin ; 55
Tokenmaxxing ; 50
Ski Bus ; 45
lorem
ipsum
dolor sit amet
consectetur
adipiscing elit
sed do eiusmod
tempor
incididunt
ut labore
et dolore
magna aliqua
ut enim ad minim
veniam
quis nostrud
exercitation
ullamco laboris
nisi ut aliquip
ex ea commodo
consequat
duis aute irure
in reprehenderit
voluptate velit
esse cillum
fugiat nulla
pariatur
excepteur sint
occaecat
cupidatat
non proident
sunt in culpa
qui officia
deserunt mollit
anim id est
laborum`;

const num = (k, d, lo, hi) => { const v = parseFloat(store.get(k)); return isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d; };
const hex = (k, d) => (/^#[0-9a-f]{6}$/i.test(store.get(k) || "") ? store.get(k) : d);
const state = {
  words: store.get("words") ?? EXAMPLE,
  image: null, equalise: store.get("equalise") === "1",
  top: num("top", 55, 15, 100), gamma: num("gamma", 100, 0, 150), lines: num("lines", 120, 30, 200),
  variety: num("variety", 20, 0, 100), rot: num("rot", 15, 0, 100),
  caseMode: ["typed", "mixed", "upper", "lower"].includes(store.get("case")) ? store.get("case") : "mixed",
  ink: hex("ink", "#000000"), paper: hex("paper", "#ffffff"),
  exportH: num("exportH", 2000, 100, 20000), margin: num("margin", 40, 0, 5000),
  blur: num("blur", 60, 10, 150), tol: num("tol", 4, 1, 60), spacing: num("spacing", 1.5, 0, 20), refine: num("refine", 8, 0, 60),
  gapFill: store.get("gapFill") !== "0",
  seed: 1, font: null, cloud: null, run: 0,
};
const params = new URLSearchParams(location.search);
if (params.has("seed")) state.seed = +params.get("seed") || 1;

// ---------- words ----------
function parseWords(text) {
  const items = [], fillers = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = line.match(/^(.*?)\s*[;\t]\s*(\d+(?:[.,]\d+)?)\s*$/);
    if (m && m[1]) items.push({ text: m[1], imp: parseFloat(m[2].replace(",", ".")) });
    else fillers.push(line);
  }
  return { items: items.filter((i) => i.imp > 0), fillers };
}

// ---------- tone ----------
const SRGB_LIN = Float32Array.from({ length: 256 }, (_, i) => { const c = i / 255; return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); });
const luminance = (h) => { const v = [1, 3, 5].map((i) => SRGB_LIN[parseInt(h.slice(i, i + 2), 16)]); return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]; };
const inverted = () => luminance(state.ink) > luminance(state.paper);
function composition() {
  const img = state.image, Wt = img ? (HT * img.naturalWidth) / img.naturalHeight : HT;
  const m = Math.min(state.margin, state.exportH * 0.4), s = (state.exportH - 2 * m) / HT; // export px per layout unit
  return { Wt, Ht: HT, m, s, We: Wt * s + 2 * m, He: state.exportH };
}
// Tone 0..1 per grid cell: how dark the image looks there (1 − L*), contrast stretched or
// equalised; with light ink on dark paper it flips, since then the letters carry the light.
// The engine spreads it over the lightness range the text can reach.
function darkness(Wg, Hg) {
  const d = new Float32Array(Wg * Hg);
  if (!state.image) { // no image yet: a soft round blob
    for (let y = 0; y < Hg; y++) for (let x = 0; x < Wg; x++) {
      const r = Math.hypot(x / Wg - 0.5, y / Hg - 0.45) / 0.55, t = Math.min(1, r);
      d[y * Wg + x] = 1 - t * t * (3 - 2 * t);
    }
  } else {
    const c = document.createElement("canvas"); c.width = Wg; c.height = Hg;
    const x = c.getContext("2d", { willReadFrequently: true });
    x.fillStyle = "#fff"; x.fillRect(0, 0, Wg, Hg);
    x.drawImage(state.image, 0, 0, Wg, Hg);
    const p = x.getImageData(0, 0, Wg, Hg).data;
    for (let i = 0; i < d.length; i++) { // perceived darkness: 1 − L*/100
      const Y = 0.2126 * SRGB_LIN[p[i * 4]] + 0.7152 * SRGB_LIN[p[i * 4 + 1]] + 0.0722 * SRGB_LIN[p[i * 4 + 2]];
      d[i] = 1 - (Y > 0.008856 ? 116 * Math.cbrt(Y) - 16 : 903.3 * Y) / 100;
    }
    if (state.equalise) {
      const order = Uint32Array.from(d.keys()).sort((a, b) => d[a] - d[b]), out = new Float32Array(d.length);
      for (let r = 0; r < d.length; ) { let e = r + 1; while (e < d.length && d[order[e]] === d[order[r]]) e++; const v = (r + e - 1) / 2 / Math.max(1, d.length - 1); for (let j = r; j < e; j++) out[order[j]] = v; r = e; }
      d.set(out);
    } else {
      const s = Float32Array.from(d).sort(), lo = s[Math.floor(0.01 * (s.length - 1))], hi = Math.max(lo + 1e-3, s[Math.floor(0.99 * (s.length - 1))]);
      for (let i = 0; i < d.length; i++) d[i] = Math.min(1, Math.max(0, (d[i] - lo) / (hi - lo)));
    }
  }
  if (inverted()) for (let i = 0; i < d.length; i++) d[i] = 1 - d[i];
  return d;
}

// ---------- run ----------
const canvas = $("c"), ctx = canvas.getContext("2d");
const status = $("status"), bar = $("bar");
const setStatus = (t) => { status.textContent = t; };
const STAGES = { placing: "placing words", rows: "filling rows", columns: "filling columns", gaps: "filling gaps", weights: "choosing weights", refining: "swapping words" };

let timer = 0;
function restart(delay = 250) { clearTimeout(timer); timer = setTimeout(start, delay); }
async function start() {
  if (!state.font) return;
  const id = ++state.run, c = composition(), { items, fillers } = parseWords(state.words);
  if (!items.length && !fillers.length) { setStatus("add some words"); return; }
  const Wg = Math.ceil(c.Wt / GRID), Hg = Math.ceil(c.Ht / GRID);
  const P = {
    lines: state.lines, topSpan: state.top / 100, gamma: state.gamma / 100, variety: state.variety / 100, rot: state.rot / 100,
    caseMode: state.caseMode, blur: state.blur / 100, tol: state.tol / 100, spacing: state.spacing / 100,
    refineMs: state.refine * 1000, gapFill: state.gapFill, range: 2.5, inverted: inverted(), presmooth: +(params.get("ps") ?? 0.35),
  };
  let lastDraw = 0;
  const cloud = new Cloud({
    font: state.font, Wt: c.Wt, Ht: c.Ht, g: GRID, dark: darkness(Wg, Hg), items, fillers, P, seed: state.seed,
    shouldStop: () => id !== state.run,
    onProgress: (stage, f) => {
      setStatus(`${STAGES[stage] || stage}…`); bar.style.transform = `scaleX(${Math.min(1, f)})`;
      if (performance.now() - lastDraw > 700 && cloud.words.length) { draw(); lastDraw = performance.now(); }
    },
    onLayout: () => draw(),
  });
  state.cloud = cloud;
  const t0 = performance.now();
  const done = await cloud.run();
  if (!done || id !== state.run) return;
  bar.style.transform = "scaleX(0)";
  draw();
  const letters = cloud.words.reduce((n, w) => n + w.letters.length, 0);
  const better = cloud.loss0 > 0 ? Math.round(100 * (1 - cloud.loss2 / cloud.loss0)) : 0;
  setStatus(`${cloud.words.length} words · ${letters} letters · weights cut the error by ${better} % · ${((performance.now() - t0) / 1000).toFixed(0)} s · click the picture to reshuffle`);
  if (params.has("debug")) { window.cloud = cloud; console.log("loss", cloud.loss0, cloud.loss1, cloud.loss2, cloud.refineStats, "fill", cloud.fillRatio, "packed", cloud.packed, "grown", cloud.grown, JSON.stringify(cloud.times)); }
}

function draw() {
  const cloud = state.cloud;
  const dpr = Math.min(window.devicePixelRatio || 1, 3), W = window.innerWidth, H = window.innerHeight;
  if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) { canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr); }
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = state.paper; ctx.fillRect(0, 0, canvas.width, canvas.height);
  if (!cloud) return;
  const c = composition(), S = Math.min(W / c.We, H / c.He), ox = (W - c.We * S) / 2, oy = (H - c.He * S) / 2;
  ctx.fillStyle = state.ink;
  cloud.draw(ctx, c.s * S * dpr, (ox + c.m * S) * dpr, (oy + c.m * S) * dpr);
}

// ---------- export ----------
function download(blob, ext) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = `wolke-${state.lines}${inverted() ? "-inverted" : ""}.${ext}`;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}
function exportSVG() {
  const cloud = state.cloud; if (!cloud) return;
  const c = composition(), n = (v) => +v.toFixed(2);
  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${n(c.We)}" height="${n(c.He)}" viewBox="0 0 ${n(c.We)} ${n(c.He)}">`,
    `<rect width="${n(c.We)}" height="${n(c.He)}" fill="${state.paper}"/>`,
    `<path fill="${state.ink}" fill-rule="nonzero" d="${cloud.svgPath(c.s, c.m, c.m)}"/>`,
    `</svg>`,
  ].join("\n");
  download(new Blob([svg], { type: "image/svg+xml" }), "svg");
}
function exportPNG() {
  const cloud = state.cloud; if (!cloud) return;
  const c = composition(), cv = document.createElement("canvas");
  cv.width = Math.round(c.We); cv.height = Math.round(c.He);
  const cx = cv.getContext("2d");
  if (!cx) return setStatus("this export is too large for the browser");
  cx.fillStyle = state.paper; cx.fillRect(0, 0, cv.width, cv.height);
  cx.fillStyle = state.ink;
  cloud.draw(cx, c.s, c.m, c.m);
  cv.toBlob((b) => (b ? download(b, "png") : setStatus("this export is too large for the browser")), "image/png");
}

// ---------- ui ----------
const sliders = [
  ["top", "top", (v) => `${v} %`], ["gamma", "gamma", (v) => (v / 100).toFixed(2)], ["lines", "lines", (v) => `${v}`],
  ["variety", "variety", (v) => `${v} %`], ["rot", "rot", (v) => `${v} %`], ["blur", "blur", (v) => (v / 100).toFixed(2)],
  ["tol", "tol", (v) => (v / 100).toFixed(2)], ["spacing", "spacing", (v) => (v / 100).toFixed(2)], ["refine", "refine", (v) => `${v} s`],
];
for (const [id, key, fmt] of sliders) {
  const el = $(id), out = el.parentElement.querySelector("output");
  el.value = state[key]; out.textContent = fmt(state[key]);
  el.addEventListener("input", () => { state[key] = +el.value; out.textContent = fmt(state[key]); store.set(key, state[key]); restart(400); });
}
$("lines").title = "smallest text: lines over the picture's height";
$("top").title = "the most important item's length, as a share of the picture's long side";
$("gamma").title = "size ∝ importance^this (1 = proportional, 0 = all featured items equal)";
$("variety").title = "how much of the free space each in-between size takes";
$("rot").title = "share of filler turned by ±90°";
$("blur").title = "how blurred the picture is judged (in line pitches): higher = viewed from further away";
$("tol").title = "how smooth the image must be under big letters";

const caseBtns = [...$("case").querySelectorAll("button")];
const syncCase = () => caseBtns.forEach((b) => b.setAttribute("aria-checked", String(b.value === state.caseMode)));
caseBtns.forEach((b) => b.addEventListener("click", () => { state.caseMode = b.value; store.set("case", b.value); syncCase(); restart(0); }));
syncCase();

$("eq").checked = state.equalise;
$("eq").addEventListener("change", (e) => { state.equalise = e.target.checked; store.set("equalise", e.target.checked ? "1" : "0"); restart(0); });
$("gapfill").checked = state.gapFill;
$("gapfill").addEventListener("change", (e) => { state.gapFill = e.target.checked; store.set("gapFill", e.target.checked ? "1" : "0"); restart(0); });
for (const key of ["ink", "paper"]) {
  $(key).value = state[key];
  $(key).addEventListener("input", (e) => {
    const was = inverted();
    state[key] = e.target.value; store.set(key, state[key]);
    if (inverted() !== was) restart(300); else draw(); // only a flip of light/dark changes the layout
  });
}
$("swap").addEventListener("click", () => {
  [state.ink, state.paper] = [state.paper, state.ink];
  for (const key of ["ink", "paper"]) { $(key).value = state[key]; store.set(key, state[key]); }
  restart(0);
});
$("export-svg").addEventListener("click", exportSVG);
$("export-png").addEventListener("click", exportPNG);
const adv = [...document.querySelectorAll(".adv")];
$("adv-toggle").addEventListener("click", () => {
  const open = adv[0].hidden;
  for (const el of adv) el.hidden = !open;
  $("adv-toggle").textContent = open ? "advanced ▾" : "advanced ▸";
  $("adv-toggle").setAttribute("aria-expanded", String(open));
});
for (const [id, key, lo, hi] of [["exp-h", "exportH", 100, 20000], ["exp-m", "margin", 0, 5000]]) {
  const el = $(id);
  el.value = state[key];
  el.addEventListener("change", () => {
    const v = Math.round(Math.min(hi, Math.max(lo, +el.value || 0)));
    el.value = v; state[key] = v; store.set(key, v); draw(); // the layout is in its own units: only the frame changes
  });
}

// words editor
const dlg = $("words-dlg"), ta = $("words");
function countWords() {
  const { items, fillers } = parseWords(state.words);
  $("word-count").textContent = `${items.length} featured · ${fillers.length} filler`;
}
countWords();
$("edit-words").addEventListener("click", () => { ta.value = state.words; dlg.hidden = false; ta.focus(); });
$("words-cancel").addEventListener("click", () => { dlg.hidden = true; });
$("words-reset").addEventListener("click", () => { ta.value = EXAMPLE; });
$("words-ok").addEventListener("click", () => {
  state.words = ta.value; store.set("words", state.words); dlg.hidden = true; countWords(); restart(0);
});

// image
$("file").addEventListener("change", (e) => { const f = e.target.files && e.target.files[0]; if (f) useImage(f); e.target.value = ""; });
function useImage(file) {
  const img = new Image();
  img.onload = () => { if (state.image) URL.revokeObjectURL(state.image.src); state.image = img; restart(0); };
  img.onerror = () => setStatus("could not read that image");
  img.src = URL.createObjectURL(file);
}
window.addEventListener("dragover", (e) => e.preventDefault());
window.addEventListener("drop", (e) => {
  e.preventDefault();
  const f = [...(e.dataTransfer?.files || [])].find((x) => x.type.startsWith("image/"));
  if (f) useImage(f);
});
canvas.addEventListener("click", () => { state.seed = (Math.random() * 2 ** 31) | 0; restart(0); });

const panel = $("panel"), toggle = $("toggle");
function setOpen(open) { panel.hidden = !open; toggle.textContent = open ? "×" : "≡"; toggle.setAttribute("aria-expanded", String(open)); store.set("open", open ? "1" : "0"); }
setOpen(store.get("open") !== "0");
toggle.addEventListener("click", () => setOpen(panel.hidden));
let rz; window.addEventListener("resize", () => { clearTimeout(rz); rz = setTimeout(draw, 60); });

setStatus("loading Anybody…");
fetch("../fonts/anybody.ttf").then((r) => r.arrayBuffer()).then((b) => {
  state.font = new Font(b);
  if (params.has("debug")) window.wolke = state;
  start();
}).catch((e) => { setStatus("could not load the font"); console.error(e); });
