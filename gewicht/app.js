// Gewicht: every letter takes its variable-font weight from its true position.
// Fonts are parsed with HarfBuzz (WASM), so advances and outlines are exact for
// any axis combination. Lines are laid out left to right, one letter at a time:
// the weight depends on where the letter sits, and where it sits depends on the
// weights before it.
import * as hb from "./hb/hbjs.js";

// Each font maps the preview value 0..1000 linearly onto one or more axes.
// With `bleed`, the axes run their full range over 0..bleed·1000 instead, and above that
// the ink spreads: the outline is dilated (grown evenly in every direction, like ink on
// blotting paper) and clipped to the letter's box, until at 1000 the box is solid.
const FONTS = [
  { id: "block", name: "Gewicht Block · to rectangles", url: "fonts/google-sans-flex.ttf",
    axes: { wght: [1, 1000], wdth: [100, 25] }, bleed: 0.8,
    note: "OFL Google Sans Flex · condensing to 800, then ink bleeds to fill each box" },
  { id: "gsf-cond", name: "Google Sans Flex · condensing", url: "fonts/google-sans-flex.ttf",
    axes: { wght: [1, 1000], wdth: [100, 25] }, note: "OFL · wght 1→1000, wdth 100→25" },
  { id: "gsf", name: "Google Sans Flex", url: "fonts/google-sans-flex.ttf",
    axes: { wght: [1, 1000] }, note: "OFL · wght 1→1000" },
  { id: "anybody", name: "Anybody · condensing", url: "fonts/anybody.ttf",
    axes: { wght: [100, 900], wdth: [100, 50] }, note: "OFL · wght 100→900, wdth 100→50" },
  { id: "roboto", name: "Roboto Flex · parametric", url: "fonts/roboto-flex.ttf",
    axes: { wght: [100, 1000], GRAD: [-200, 150], XOPQ: [27, 175], YOPQ: [25, 135], XTRA: [603, 323], wdth: [100, 25] },
    note: "OFL · wght, GRAD, XOPQ, YOPQ, XTRA, wdth together" },
  { id: "science", name: "Science Gothic · condensing", url: "fonts/science-gothic.ttf",
    axes: { wght: [100, 900], wdth: [100, 50] }, note: "OFL · wght 100→900, wdth 100→50" },
  { id: "sofia", name: "Sofia Sans Extra Condensed", url: "fonts/sofia-sans-extra-condensed.ttf",
    axes: { wght: [1, 1000] }, note: "OFL · wght 1→1000" },
  { id: "switzer", name: "Switzer", fontshare: "switzer",
    fallback: "https://cdn.fontshare.com/wf/HJHZ26OECMTXRH7JXPFC7EVIHDSLT2RA/LJRNLR7WCPF3PY3SZ7B2LHNUTQMFNCHL/4MCJYGQDIOOXHWSIIB2OYNDBEALJSOGN.ttf",
    axes: { wght: [100, 900] }, note: "Fontshare · wght 100→900" },
  { id: "cabinet", name: "Cabinet Grotesk", fontshare: "cabinet-grotesk",
    fallback: "https://cdn.fontshare.com/wf/J2PZYZURCR7HNQKXCZ4VXYA3K5FFCCLT/PZSZLWHMBCE7FFGOUYDEU33FAESUMA3X/JFDL5FBAQ2WMYL3LGKSCZKAIFCS2UQ63.ttf",
    axes: { wght: [100, 900] }, note: "Fontshare · wght 100→900" },
];

// resolution = lines of text on the screen height; the slider is logarithmic
const MIN_LINES = 3, MAX_LINES = 200;
const linesFromSlider = (r) => Math.round(MIN_LINES * Math.pow(MAX_LINES / MIN_LINES, r / 1000));
const sliderFromLines = (l) => Math.round((1000 * Math.log(l / MIN_LINES)) / Math.log(MAX_LINES / MIN_LINES));

const LOREM = `Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. Ut enim ad minim veniam, quis nostrud exercitation ullamco laboris nisi ut aliquip ex ea commodo consequat. Duis aute irure dolor in reprehenderit in voluptate velit esse cillum dolore eu fugiat nulla pariatur. Excepteur sint occaecat cupidatat non proident, sunt in culpa qui officia deserunt mollit anim id est laborum. Sed ut perspiciatis unde omnis iste natus error sit voluptatem accusantium doloremque laudantium, totam rem aperiam, eaque ipsa quae ab illo inventore veritatis et quasi architecto beatae vitae dicta sunt explicabo. Nemo enim ipsam voluptatem quia voluptas sit aspernatur aut odit aut fugit, sed quia consequuntur magni dolores eos qui ratione voluptatem sequi nesciunt. Neque porro quisquam est, qui dolorem ipsum quia dolor sit amet, consectetur, adipisci velit, sed quia non numquam eius modi tempora incidunt ut labore et dolore magnam aliquam quaerat voluptatem. Ut enim ad minima veniam, quis nostrum exercitationem ullam corporis suscipit laboriosam, nisi ut aliquid ex ea commodi consequatur? Quis autem vel eum iure reprehenderit qui in ea voluptate velit esse quam nihil molestiae consequatur, vel illum qui dolorem eum fugiat quo voluptas nulla pariatur? At vero eos et accusamus et iusto odio dignissimos ducimus qui blanditiis praesentium voluptatum deleniti atque corrupti quos dolores et quas molestias excepturi sint occaecati cupiditate non provident, similique sunt in culpa qui officia deserunt mollitia animi, id est laborum et dolorum fuga. Et harum quidem rerum facilis est et expedita distinctio. Nam libero tempore, cum soluta nobis est eligendi optio cumque nihil impedit quo minus id quod maxime placeat facere possimus, omnis voluptas assumenda est, omnis dolor repellendus. `;

const CHARS = [...new Set(LOREM)];
const CHAR_INDEX = new Map(CHARS.map((c, i) => [c, i]));
const IS_SPACE = CHARS.map((c) => /\s/.test(c));
const IS_PUNCT = CHARS.map((c) => !/\s/.test(c) && !/\p{L}/u.test(c));
const TEXT_IDX = Uint16Array.from(LOREM, (c) => CHAR_INDEX.get(c));
const LEVELS = 251; // weight quantised in steps of 4/1000, invisible but keeps caches small
const COV_STEPS = 1500; // coverage lookup 0..1.5 in steps of 0.001

// ---------- fonts ----------

class VFont {
  constructor(buffer, spec) {
    this.face = new hb.Face(new hb.Blob(buffer));
    this.font = new hb.Font(this.face);
    this.upem = this.face.upem;
    this.spec = spec;
    const fvar = new Map(this.face.getAxisInfos ? Object.entries(this.face.getAxisInfos()) : []);
    this.axes = Object.entries(spec.axes).map(([tag, [a, b]]) => {
      const info = fvar.get(tag); // clamp to the font's real range if we can read it
      const lo = info ? info.min : -Infinity, hi = info ? info.max : Infinity;
      return { tag, a: Math.min(hi, Math.max(lo, a)), b: Math.min(hi, Math.max(lo, b)) };
    });
    this.gids = CHARS.map((c) => this.font.nominalGlyph(c.codePointAt(0)) ?? 0);
    const n = CHARS.length;
    this.adv = new Float32Array(LEVELS * n);
    this.advDone = new Uint8Array(LEVELS);
    this.paths = new Array(LEVELS * n);
    this.pathD = new Array(LEVELS * n); // the same outlines as SVG path data, for export
    this.cur = NaN;
    this.bleedL = spec.bleed ? Math.round(spec.bleed * (LEVELS - 1)) : LEVELS - 1;
    // vertical metrics at mid weight, in font units: x-height, ascender, descender
    this.setLevel((LEVELS - 1) >> 1);
    const ext = (c) => this.font.glyphExtents(this.font.nominalGlyph(c.codePointAt(0)) ?? 0);
    const x = ext("x"), l = ext("l"), pq = ext("p");
    this.xh = x ? x.yBearing : this.upem * 0.5;
    this.asc = l ? l.yBearing : this.upem * 0.72;
    this.desc = pq ? -(pq.yBearing + pq.height) : this.upem * 0.2;
    if (spec.bleed) this.prepareBleed();
    this.computeCoverage();
  }
  setLevel(L) {
    const t = Math.min(1, L / this.bleedL); // axis position; constant once the bleed starts
    if (this.cur === t) return;
    this.font.setVariations(this.axes.map((x) => new hb.Variation(x.tag, x.a + (x.b - x.a) * t)));
    this.cur = t;
  }
  bleed(L) { return L > this.bleedL ? (L - this.bleedL) / (LEVELS - 1 - this.bleedL) : 0; }
  radius(L, ci) { const NB = LEVELS - 1 - this.bleedL; return this.rAt[ci * (NB + 1) + (L - this.bleedL)]; }
  // Per letter: its box (full advance; baseline or descender up to x-height, cap height or
  // ascender, never cutting the outline) and the dilation radius that just fills the box,
  // found by bisection on a small canvas. Ink coverage rises much faster than the radius,
  // so the radius for each bleed level is picked to make the coverage of the box rise
  // evenly from the plain letter to the solid box.
  prepareBleed() {
    this.setLevel(this.bleedL);
    const f = this.font, E = (c) => f.glyphExtents(f.nominalGlyph(c.codePointAt(0)) ?? 0);
    const xh = E("x").yBearing, asc = E("l").yBearing, cap = (E("H") || E("l")).yBearing;
    const dsc = E("p").yBearing + E("p").height; // negative
    const n = CHARS.length, px = 120 / (asc - dsc); // canvas pixels per font unit
    const NB = LEVELS - 1 - this.bleedL; // bleed levels above the plain letter
    this.box = new Array(n); this.rAt = new Float32Array(n * (NB + 1));
    const cv = document.createElement("canvas"), cx = cv.getContext("2d", { willReadFrequently: true });
    for (let ci = 0; ci < n; ci++) {
      const gid = this.gids[ci], e = f.glyphExtents(gid), d = f.glyphToPath(gid);
      if (!e || !d || e.width <= 0) { this.box[ci] = null; continue; } // the space stays empty
      const yTop = e.yBearing, yBot = e.yBearing + e.height;
      const top = Math.max(yTop, yTop <= xh * 1.15 ? xh : yTop <= (cap + asc) / 2 ? cap : asc);
      const bot = Math.min(yBot, yBot < 0.3 * dsc ? dsc : 0);
      const x0 = Math.min(0, e.xBearing), x1 = Math.max(f.glyphHAdvance(gid), e.xBearing + e.width);
      const box = (this.box[ci] = { x0, x1, bot, top });
      const path = new Path2D(d);
      const w = Math.ceil((x1 - x0) * px) + 4, h = Math.ceil((top - bot) * px) + 4;
      cv.width = w; cv.height = h;
      const draw = (r) => {
        cx.setTransform(1, 0, 0, 1, 0, 0); cx.clearRect(0, 0, w, h);
        cx.setTransform(px, 0, 0, -px, 2 - x0 * px, 2 + top * px);
        drawBleed(cx, path, box, r, 0);
        return cx.getImageData(2, 2, w - 4, h - 4).data;
      };
      const full = (r) => { const a = draw(r); for (let i = 3; i < a.length; i += 4) if (a[i] < 200) return false; return true; };
      const cover = (r) => { const a = draw(r); let sum = 0; for (let i = 3; i < a.length; i += 4) sum += a[i]; return sum / (255 * (a.length / 4)); };
      let lo = 0, hi = Math.hypot(x1 - x0, top - bot);
      for (let it = 0; it < 12; it++) { const m = (lo + hi) / 2; if (full(m)) hi = m; else lo = m; }
      const rf = hi, S = 24, rs = [], cs = [];
      for (let i = 0; i <= S; i++) { rs.push((rf * i) / S); cs.push(cover(rs[i])); }
      for (let i = 1; i <= S; i++) cs[i] = Math.max(cs[i], cs[i - 1]);
      for (let j = 0; j <= NB; j++) { // radius at which coverage reaches its share of the way
        const c = cs[0] + (cs[S] - cs[0]) * (j / NB);
        let i = 1; while (i < S && cs[i] < c) i++;
        const t = cs[i] > cs[i - 1] ? (c - cs[i - 1]) / (cs[i] - cs[i - 1]) : 1;
        this.rAt[ci * (NB + 1) + j] = j === NB ? rf : rs[i - 1] + (rs[i] - rs[i - 1]) * Math.min(1, Math.max(0, t));
      }
    }
  }
  // How dark a letter makes the cell it stands for: ink area / (advance × line pitch), so
  // a lowercase letter is measured against the whole line height, not just its x-height.
  // Every letter is drawn at every 5th level and its pixels are added up; the levels in
  // between are interpolated. Then for each coverage 0..1.5 (in 0.001 steps) the level
  // that comes closest is stored, per letter.
  // The darkness scale 0..1000 runs from the lightest to the darkest tone running text
  // can reach on average (spaces included, letters weighted by how often they occur), so
  // black is as black as the font gets. Letters that can't reach a tone on their own are
  // balanced by their neighbours (error diffusion in layout()).
  computeCoverage() {
    const n = CHARS.length, em = 48, k = em / this.upem, cellW = 2 * em, cellH = 2 * em;
    const lineFU = LEADING * this.xh; // line pitch in font units, same as in layout()
    const cv = document.createElement("canvas"); cv.width = cellW * n; cv.height = cellH;
    const cx = cv.getContext("2d", { willReadFrequently: true });
    const cov = new Float32Array(n * LEVELS), samples = [];
    for (let L = 0; L < LEVELS; L += 5) samples.push(L);
    if (samples[samples.length - 1] !== LEVELS - 1) samples.push(LEVELS - 1);
    for (const L of samples) {
      this.ensurePaths(CHARS.map((_, ci) => L * n + ci));
      cx.setTransform(1, 0, 0, 1, 0, 0); cx.clearRect(0, 0, cv.width, cv.height);
      for (let ci = 0; ci < n; ci++) {
        const path = this.paths[L * n + ci];
        if (!path) continue;
        cx.setTransform(k, 0, 0, -k, ci * cellW + 0.5 * em, 1.25 * em);
        const b = this.bleed(L), box = b > 0 && this.box[ci];
        if (!box) cx.fill(path);
        else if (b >= 1) cx.fillRect(box.x0, box.bot, box.x1 - box.x0, box.top - box.bot);
        else drawBleed(cx, path, box, this.radius(L, ci), 0);
      }
      const a = cx.getImageData(0, 0, cv.width, cv.height).data, sums = new Float64Array(n);
      for (let y = 0; y < cellH; y++) {
        const row = y * cv.width;
        for (let x = 0; x < cv.width; x++) sums[(x / cellW) | 0] += a[(row + x) * 4 + 3];
      }
      for (let ci = 0; ci < n; ci++) {
        const ink = sums[ci] / 255 / (k * k), adv = this.advance(ci, L); // font units²
        cov[ci * LEVELS + L] = adv > 0 ? ink / (adv * lineFU) : 0;
      }
    }
    for (let j = 0; j + 1 < samples.length; j++) {
      const A = samples[j], B = samples[j + 1];
      for (let L = A + 1; L < B; L++) {
        const t = (L - A) / (B - A);
        for (let ci = 0; ci < n; ci++) cov[ci * LEVELS + L] = cov[ci * LEVELS + A] * (1 - t) + cov[ci * LEVELS + B] * t;
      }
    }
    this.coverage = cov;
    const freq = new Float64Array(n);
    for (const ci of TEXT_IDX) freq[ci]++;
    this.inked = CHARS.map((_, ci) => cov.subarray(ci * LEVELS, (ci + 1) * LEVELS).some((x) => x > 0));
    this.freq = freq;
    this.tones = new Map();
    for (let ci = 0; ci < n; ci++) { // lightest and darkest level per letter
      let Lmin = 0, Lmax = LEVELS - 1; // an empty glyph (the space) follows the tone: thin when light
      if (this.inked[ci]) for (let L = 0; L < LEVELS; L++) {
        if (cov[ci * LEVELS + L] < cov[ci * LEVELS + Lmin]) Lmin = L;
        if (cov[ci * LEVELS + L] > cov[ci * LEVELS + Lmax]) Lmax = L;
      }
      this.lmin = this.lmin || new Uint8Array(n); this.lmax = this.lmax || new Uint8Array(n);
      this.lmin[ci] = Lmin; this.lmax[ci] = Lmax;
    }
    this.pick = new Uint8Array(n * (COV_STEPS + 1));
    for (let ci = 0; ci < n; ci++) {
      if (!this.inked[ci]) continue;
      const c = cov.subarray(ci * LEVELS, (ci + 1) * LEVELS);
      for (let q = 0; q <= COV_STEPS; q++) {
        const t = q / 1000;
        let best = 0, err = Infinity;
        for (let L = 0; L < LEVELS; L++) { const e = Math.abs(c[L] - t); if (e < err - 1e-9) { err = e; best = L; } }
        this.pick[ci * (COV_STEPS + 1) + q] = best;
      }
    }
  }
  // level for a wanted coverage; an empty glyph (space) just follows the darkness d (0..1)
  level(ci, want, d) {
    if (!this.inked[ci]) return Math.round(Math.min(1, Math.max(0, d)) * (LEVELS - 1));
    return this.pick[ci * (COV_STEPS + 1) + Math.round(Math.min(COV_STEPS, Math.max(0, want * 1000)))];
  }
  cov(ci, L) { return this.coverage[ci * LEVELS + L]; }
  // +1 if outer contours run anticlockwise (y up, as in CFF fonts), −1 if clockwise (TrueType)
  outerSign() {
    if (this._sign) return this._sign;
    const ci = CHAR_INDEX.get("l") ?? 0, d = this.font.glyphToPath(this.gids[ci]) || "";
    const v = (d.match(/-?\d*\.?\d+(?:e[-+]?\d+)?/gi) || []).map(Number);
    let a = 0;
    for (let i = 0; i + 3 < v.length; i += 2) a += v[i] * v[i + 3] - v[i + 2] * v[i + 1];
    return (this._sign = a < 0 ? -1 : 1);
  }
  // Outline (font units, y up) of a bleeding letter, traced from a large rendering.
  traceBleed(L, ci) {
    const n = CHARS.length, key = L * n + ci;
    this.traced = this.traced || new Map();
    if (this.traced.has(key)) return this.traced.get(key);
    this.ensurePaths([this.bleedL * n + ci]);
    const box = this.box[ci], path = this.paths[this.bleedL * n + ci], px = 300 / this.upem;
    const w = Math.ceil((box.x1 - box.x0) * px) + 4, h = Math.ceil((box.top - box.bot) * px) + 4;
    const cv = (this._tc = this._tc || document.createElement("canvas"));
    cv.width = w; cv.height = h;
    const cx = cv.getContext("2d", { willReadFrequently: true });
    cx.setTransform(px, 0, 0, -px, 2 - box.x0 * px, 2 + box.top * px);
    drawBleed(cx, path, box, this.radius(L, ci), 0);
    const a = cx.getImageData(0, 0, w, h).data, A = new Float32Array(w * h);
    for (let i = 0; i < A.length; i++) A[i] = a[i * 4 + 3];
    const flip = this.outerSign() < 0; // traced loops run anticlockwise (y up) around the ink
    const d = marchingSquares(A, w, h, 128).map((loop) => {
      let pts = simplify(loop, 0.3).map(([X, Y]) => [box.x0 + (X - 2) / px, box.top - (Y - 2) / px]);
      if (flip) pts = pts.reverse();
      return "M" + pts.map(([x, y]) => `${+x.toFixed(1)},${+y.toFixed(1)}`).join("L") + "Z";
    }).join("");
    this.traced.set(key, d);
    return d;
  }
  // The darkness scale: lightest and darkest average ink share of running text, letters
  // weighted by how often they occur. Ignored characters (skip[ci]) don't count.
  tone(skip) {
    const key = skip.join("");
    if (!this.tones.has(key)) {
      let inkLo = 0, areaLo = 0, inkHi = 0, areaHi = 0;
      for (let ci = 0; ci < CHARS.length; ci++) {
        if (skip[ci]) continue;
        const f = this.freq[ci], a0 = this.advance(ci, this.lmin[ci]), a1 = this.advance(ci, this.lmax[ci]);
        inkLo += f * this.cov(ci, this.lmin[ci]) * a0; areaLo += f * a0;
        inkHi += f * this.cov(ci, this.lmax[ci]) * a1; areaHi += f * a1;
      }
      const lo = inkLo / areaLo, hi = inkHi / areaHi;
      this.tones.set(key, hi > lo ? { lo, hi } : { lo: 0, hi: 1 });
    }
    return this.tones.get(key);
  }
  advance(ci, L) { // in font units
    if (!this.advDone[L]) {
      this.setLevel(L);
      const n = CHARS.length, base = L * n;
      for (let i = 0; i < n; i++) this.adv[base + i] = this.font.glyphHAdvance(this.gids[i]);
      this.advDone[L] = 1;
    }
    return this.adv[L * CHARS.length + ci];
  }
  ensurePaths(keys) { // keys: sorted list of L*n+ci still missing
    const n = CHARS.length;
    for (const k of keys) {
      if (this.paths[k] !== undefined) continue;
      const L = (k / n) | 0, ci = k % n;
      if (L > this.bleedL) { // the bleed reuses the outline where the axes end
        this.ensurePaths([this.bleedL * n + ci]);
        this.paths[k] = this.paths[this.bleedL * n + ci];
        this.pathD[k] = this.pathD[this.bleedL * n + ci];
        continue;
      }
      this.setLevel(L);
      const d = this.font.glyphToPath(this.gids[ci]);
      this.paths[k] = d ? new Path2D(d) : null;
      this.pathD[k] = d || null;
    }
  }
}

// Fill the outline dilated by r (fill plus a stroke of width 2r with round joins is exactly
// the set of points within r of the letter), clipped to the box. `pad` widens the box a hair
// sideways so neighbouring boxes overlap instead of leaving an antialiasing seam.
function drawBleed(cx, path, box, r, pad) {
  cx.save();
  cx.beginPath(); cx.rect(box.x0 - pad, box.bot, box.x1 - box.x0 + 2 * pad, box.top - box.bot); cx.clip();
  cx.fill(path);
  if (r > 0) { cx.lineWidth = 2 * r; cx.lineJoin = "round"; cx.stroke(path); }
  cx.restore();
}

const fontCache = new Map();
async function fontBytes(spec) {
  if (spec.url) return (await fetch(spec.url)).arrayBuffer();
  let url = spec.fallback;
  try {
    const css = await (await fetch(`https://api.fontshare.com/v2/css?f[]=${spec.fontshare}@1&display=swap`)).text();
    const m = css.match(/url\('([^']+\.ttf)'\)/);
    if (m) url = m[1].startsWith("//") ? "https:" + m[1] : m[1];
  } catch {}
  return (await fetch(url)).arrayBuffer();
}
function loadFont(spec) {
  if (!fontCache.has(spec.id)) {
    fontCache.set(spec.id, fontBytes(spec).then((b) => new VFont(b, spec)).catch((e) => {
      fontCache.delete(spec.id);
      throw e;
    }));
  }
  return fontCache.get(spec.id);
}

// ---------- random, noise, fields ----------

function mulberry32(a) {
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function perlin(seed) {
  const rnd = mulberry32(seed), p = new Uint8Array(512), perm = [...Array(256).keys()];
  for (let i = 255; i > 0; i--) { const j = (rnd() * (i + 1)) | 0; [perm[i], perm[j]] = [perm[j], perm[i]]; }
  for (let i = 0; i < 512; i++) p[i] = perm[i & 255];
  const fade = (t) => t * t * t * (t * (t * 6 - 15) + 10);
  const grad = (h, x, y) => { switch (h & 7) {
    case 0: return x + y; case 1: return -x + y; case 2: return x - y; case 3: return -x - y;
    case 4: return x; case 5: return -x; case 6: return y; default: return -y; } };
  return (x, y) => {
    const X = Math.floor(x), Y = Math.floor(y), xf = x - X, yf = y - Y, xi = X & 255, yi = Y & 255;
    const u = fade(xf), v = fade(yf);
    const aa = p[p[xi] + yi], ab = p[p[xi] + yi + 1], ba = p[p[xi + 1] + yi], bb = p[p[xi + 1] + yi + 1];
    const x1 = grad(aa, xf, yf) + u * (grad(ba, xf - 1, yf) - grad(aa, xf, yf));
    const x2 = grad(ab, xf, yf - 1) + u * (grad(bb, xf - 1, yf - 1) - grad(ab, xf, yf - 1));
    return x1 + v * (x2 - x1);
  };
}

// Replace every grid value by its rank, so all values 0..1 are equally likely.
// Equal values share one rank (the middle of their run), so a flat area such as
// a white background stays flat instead of being smeared over the whole range.
function equalise(grid) {
  const n = grid.length, order = new Uint32Array(n).map((_, i) => i);
  order.sort((a, b) => grid[a] - grid[b]);
  const out = new Float32Array(n);
  for (let r = 0; r < n; ) {
    let e = r + 1;
    while (e < n && grid[order[e]] === grid[order[r]]) e++;
    const v = (r + e - 1) / 2 / Math.max(1, n - 1);
    for (let j = r; j < e; j++) out[order[j]] = v;
    r = e;
  }
  return out;
}

function gridSampler(g, gw, gh, W, H) {
  return (x, y) => {
    const fx = Math.min(gw - 1, Math.max(0, (x / W) * gw - 0.5));
    const fy = Math.min(gh - 1, Math.max(0, (y / H) * gh - 0.5));
    const x0 = fx | 0, y0 = fy | 0, x1 = Math.min(gw - 1, x0 + 1), y1 = Math.min(gh - 1, y0 + 1);
    const tx = fx - x0, ty = fy - y0;
    const a = g[y0 * gw + x0] + (g[y0 * gw + x1] - g[y0 * gw + x0]) * tx;
    const b = g[y1 * gw + x0] + (g[y1 * gw + x1] - g[y1 * gw + x0]) * tx;
    return 1000 * (a + (b - a) * ty);
  };
}

const smooth = (t) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));

function gridSize(W, H, long = 320) {
  const s = long / Math.max(W, H);
  return [Math.max(2, Math.round(W * s)), Math.max(2, Math.round(H * s))];
}

function noiseField(W, H, seed) {
  const [gw, gh] = gridSize(W, H), n = perlin(seed);
  const f = 3.2 / Math.max(gw, gh); // about three blobs across the long side
  const g = new Float32Array(gw * gh);
  for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) {
    let v = 0, amp = 1, fr = f;
    for (let o = 0; o < 4; o++) { v += amp * n(x * fr + 17.3 * o, y * fr - 9.1 * o); amp *= 0.5; fr *= 2; }
    g[y * gw + x] = v;
  }
  return gridSampler(equalise(g), gw, gh, W, H);
}

const SRGB_LIN = Float32Array.from({ length: 256 }, (_, i) => {
  const c = i / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
});

function imageField(img, W, H) {
  const [gw, gh] = gridSize(W, H);
  const c = document.createElement("canvas"); c.width = gw; c.height = gh;
  const x = c.getContext("2d", { willReadFrequently: true });
  x.fillStyle = "#fff"; x.fillRect(0, 0, gw, gh);
  // fit: as large as possible with all of the image on screen; fill: as small as possible
  // with no gaps. Centred on the axis that has room to spare.
  const iw = img.naturalWidth || img.width, ih = img.naturalHeight || img.height;
  const s = (state.fit === "fill" ? Math.max : Math.min)(gw / iw, gh / ih);
  const dw = iw * s, dh = ih * s, dx = (gw - dw) / 2, dy = (gh - dh) / 2;
  x.drawImage(img, dx, dy, dw, dh);
  const d = x.getImageData(0, 0, gw, gh).data;
  // only cells on the image count for the tone statistics; fit's margins stay white (0)
  const inside = [];
  for (let y = 0; y < gh; y++) for (let i = 0; i < gw; i++) {
    if (i + 0.5 >= dx && i + 0.5 <= dx + dw && y + 0.5 >= dy && y + 0.5 <= dy + dh) inside.push(y * gw + i);
  }
  // Darkness = the share of black ink a pixel needs: black and white mixed at that ratio
  // give the pixel's luminance in linear light (sRGB 128 needs about 78 % black, not 50 %).
  let v = new Float32Array(inside.length);
  inside.forEach((p, j) => {
    const Y = 0.2126 * SRGB_LIN[d[p * 4]] + 0.7152 * SRGB_LIN[d[p * 4 + 1]] + 0.0722 * SRGB_LIN[d[p * 4 + 2]];
    v[j] = Math.round(1000 * (1 - Y));
  });
  if (state.equalise) v = equalise(v); // every darkness equally often
  else {
    // stretch contrast (1st to 99th percentile): flat areas keep their tone,
    // so a white background stays white and black stays black
    const hist = new Uint32Array(1001);
    for (const t of v) hist[t]++;
    const pct = (q) => { let acc = 0; for (let t = 0; t <= 1000; t++) { acc += hist[t]; if (acc >= q * v.length) return t; } return 1000; };
    const lo = pct(0.01), hi = Math.max(lo + 1, pct(0.99));
    for (let j = 0; j < v.length; j++) v[j] = Math.min(1, Math.max(0, (v[j] - lo) / (hi - lo)));
  }
  const g = new Float32Array(gw * gh);
  inside.forEach((p, j) => { g[p] = v[j]; });
  const field = gridSampler(g, gw, gh, W, H); // dark pixels → heavy letters
  // where the image sits on screen: text is only set there (fit leaves bands empty)
  field.rect = { x: (dx * W) / gw, y: (dy * H) / gh, w: (dw * W) / gw, h: (dh * H) / gh };
  return field;
}

function makeField(mode, W, H) {
  switch (mode) {
    case "gradient": return (x, y) => 1000 * smooth((x / W + y / H) / 2);
    case "noise": return noiseField(W, H, state.seed);
    case "steps": return (x) => 100 * Math.min(10, Math.max(0, Math.floor((x / W) * 11)));
    case "radial": return (x, y) => {
      const d = Math.hypot((x - W / 2) / (W / 2), (y - H / 2) / (H / 2)) / Math.SQRT2;
      return 1000 * (1 - smooth(d));
    };
    case "white": return () => 0; // debug: everything at the lightest weight
    case "black": return () => 1000; // debug: everything at the heaviest weight
    case "image": return state.image ? imageField(state.image, W, H) : (x, y) => 1000 * smooth((x / W + y / H) / 2);
  }
}

// ---------- layout + render ----------

const canvas = document.getElementById("c");
const ctx = canvas.getContext("2d");
const $ = (id) => document.getElementById(id);
const store = { get(k) { try { return localStorage.getItem("gewicht." + k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem("gewicht." + k, v); } catch {} } };

const state = {
  lines: +(store.get("lines") ?? 36),
  font: store.get("font") ?? FONTS[0].id,
  mode: store.get("mode") ?? "gradient",
  seed: (Math.random() * 2 ** 31) | 0,
  image: null,
  equalise: store.get("equalise") === "1",
  ignoreSpaces: store.get("ignoreSpaces") === "1",
  ignorePunct: store.get("ignorePunct") === "1",
  // colours; the old "white on black" setting carries over
  ink: /^#[0-9a-f]{6}$/i.test(store.get("ink") || "") ? store.get("ink") : store.get("invert") === "1" ? "#ffffff" : "#000000",
  paper: /^#[0-9a-f]{6}$/i.test(store.get("paper") || "") ? store.get("paper") : store.get("invert") === "1" ? "#000000" : "#ffffff",
  exportH: Math.min(20000, Math.max(100, +(store.get("exportH") ?? 2000) || 2000)),
  margin: Math.min(5000, Math.max(0, +(store.get("margin") ?? 40) || 0)),
  last: null, // the last layout drawn, for export
  fit: ["fill", "cover"].includes(store.get("fit")) ? "fill" : "fit", // "cover" was the old name
  vfont: null,
  field: null, fieldKey: "",
};
const params = new URLSearchParams(location.search); // ?font=roboto&mode=noise&lines=60
if (params.has("font")) state.font = params.get("font");
if (params.has("mode")) state.mode = params.get("mode");
if (params.has("lines")) state.lines = +params.get("lines");
state.lines = Math.round(Math.min(MAX_LINES, Math.max(MIN_LINES, state.lines || 36)));
if (!FONTS.some((f) => f.id === state.font)) state.font = FONTS[0].id;
if (!["gradient", "noise", "steps", "radial", "image", "white", "black"].includes(state.mode)) state.mode = "gradient";
if (state.mode === "image") state.mode = "gradient";

const DEBUG = new URLSearchParams(location.search).has("debug");
const LEADING = +(new URLSearchParams(location.search).get("lh") || 1.4);

// Error diffusion along the text. Each letter stands for a cell (its advance × the line
// pitch) and should put ink = darkness × cell area into it. It picks the level that gets
// closest, counting what earlier letters owe; what is still missing (or too much) is
// handed on like Floyd–Steinberg: 7/16 to the next letter, 9/16 to the line below,
// spread 3:5:1 over the stretch under, left of and right of the letter. The line below
// collects it from a buffer of narrow columns as its letters land on them. So a full
// stop that can't get dark enough makes its neighbours a bit heavier, and over any
// larger area the ink adds up to the tone.
function layout(vf, field, W, H, lines) {
  // W × H is the text area (the composition minus its margin); positions are relative to
  // it. `lines` rows share the height evenly; the pitch is LEADING x-heights, which sets the size.
  const X0 = 0, X1 = W, Y0 = 0;
  const lineH = H / lines;
  const size = (lineH / LEADING) * (vf.upem / vf.xh);
  const k = size / vf.upem, n = CHARS.length, T = TEXT_IDX.length;
  // ignored characters keep the plain weight for their tone and pass debts straight on
  const skip = CHARS.map((_, ci) => (state.ignoreSpaces && IS_SPACE[ci]) || (state.ignorePunct && IS_PUNCT[ci]));
  const xh = vf.xh * k, { lo, hi } = vf.tone(skip);
  const rnd = mulberry32(state.seed ^ 0x9e3779b9);
  const xs = [], ys = [], keys = [], dbg = { ink: 0, want: 0, area: 0, lost: 0 };
  // column buffers in px; `cur` holds what the line above handed down, `nxt` collects for the next
  const bw = Math.max(1, lineH / 4), nb = Math.ceil(W / bw) + 4;
  let cur = new Float64Array(nb), nxt = new Float64Array(nb);
  const cap = 2 * lineH * lineH; // no single debt bigger than about three letters' worth
  const clampE = (e) => Math.max(-cap, Math.min(cap, e));
  const span = (buf, a, b, take) => { // sum of buf over [a, b), optionally removing it
    let sum = 0;
    for (let j = Math.max(0, Math.floor(a / bw)), J = Math.min(nb - 1, Math.floor(b / bw)); j <= J; j++) {
      const f = (Math.min(b, (j + 1) * bw) - Math.max(a, j * bw)) / bw;
      if (f <= 0) continue;
      sum += buf[j] * f;
      if (take) buf[j] -= buf[j] * f;
    }
    return sum;
  };
  const spread = (buf, a, b, amount) => { // add amount evenly over [a, b)
    a = Math.max(0, a); b = Math.min(nb * bw, b);
    if (b <= a) return;
    for (let j = Math.floor(a / bw), J = Math.min(nb - 1, Math.floor(b / bw)); j <= J; j++) {
      const w = Math.min(b, (j + 1) * bw) - Math.max(a, j * bw);
      if (w > 0) buf[j] += (amount * w) / (b - a);
    }
  };
  for (let row = 0; row < lines; row++) {
    const yc = Y0 + lineH * (row + 0.5); // x-height centre, where the field is sampled
    const base = yc + xh / 2;
    [cur, nxt] = [nxt, cur]; nxt.fill(0);
    let i = (rnd() * T) | 0, x = X0, carry = 0;
    for (;;) {
      const ci = TEXT_IDX[i % T];
      // the level depends on the letter's width (centre, cell area, debts under it),
      // which depends on the level: iterate
      let adv = size * 0.5, L = 0, want = 0, d = 0;
      if (skip[ci]) {
        for (let it = 0; it < 3; it++) {
          d = Math.min(1000, Math.max(0, field(x + adv / 2, yc))) / 1000;
          L = Math.round(d * (LEVELS - 1));
          adv = vf.advance(ci, L) * k;
        }
        if (x + adv > X1) break;
        carry += span(cur, x, x + adv, true);
        xs.push(x); ys.push(base); keys.push(L * n + ci);
        x += adv; i++;
        continue;
      }
      for (let it = 0; it < 3; it++) {
        d = Math.min(1000, Math.max(0, field(x + adv / 2, yc))) / 1000;
        const area = adv * lineH;
        want = lo + (hi - lo) * d + (carry + span(cur, x, x + adv, false)) / area;
        L = vf.level(ci, want, d);
        adv = vf.advance(ci, L) * k;
      }
      if (x + adv > X1) break;
      const area = adv * lineH;
      const owed = carry + span(cur, x, x + adv, true);
      const err = clampE((lo + (hi - lo) * d) * area + owed - vf.cov(ci, L) * area);
      carry = (err * 7) / 16;
      spread(nxt, x - adv, x, (err * 3) / 16);
      spread(nxt, x, x + adv, (err * 5) / 16);
      spread(nxt, x + adv, x + 2 * adv, err / 16);
      xs.push(x); ys.push(base); keys.push(L * n + ci);
      if (DEBUG) { dbg.ink += vf.cov(ci, L) * area; dbg.want += (lo + (hi - lo) * d) * area; dbg.area += area; }
      x += adv; i++;
    }
    if (DEBUG) dbg.lost += Math.abs(carry);
  }
  if (DEBUG) console.log(`ink ${(dbg.ink / dbg.area).toFixed(3)} wanted ${(dbg.want / dbg.area).toFixed(3)} lost at line ends ${(dbg.lost / dbg.area).toFixed(4)}`);
  return { xs, ys, keys, k };
}

// Relative luminance of a #rrggbb colour (linear light, 0..1).
function luminance(hex) {
  const v = [1, 3, 5].map((i) => SRGB_LIN[parseInt(hex.slice(i, i + 2), 16)]);
  return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2];
}
// Is the ink lighter than the paper? Then the letters carry light, not darkness.
const inverted = () => luminance(state.ink) > luminance(state.paper);

// The composition is laid out once, in export pixels: `exportH` tall with `margin` all
// round. With an image in fit mode its width follows the image (the text area has the
// image's proportions); otherwise it follows the screen's proportions. The screen shows
// that composition scaled to fit, so what you see is exactly what gets exported, the
// same on every device.
function composition() {
  const He = state.exportH, m = Math.min(state.margin, He * 0.4), Ht = He - 2 * m;
  const W = window.innerWidth, H = window.innerHeight, img = state.mode === "image" && state.image;
  const Wt = img && state.fit === "fit" ? (Ht * img.naturalWidth) / img.naturalHeight : (He * W) / H - 2 * m;
  return { We: Wt + 2 * m, He, m, Wt: Math.max(1, Wt), Ht };
}

// Draw a layout: s = screen pixels per composition pixel, (ox, oy) = where the text area starts.
function drawLayout(cx, lay, vf, s0, ox, oy) {
  const { xs, ys, keys, k } = lay, s = k * s0, n = CHARS.length, pad = 0.6 / s;
  for (let j = 0; j < keys.length; j++) {
    const key = keys[j], p = vf.paths[key];
    if (!p) continue;
    cx.setTransform(s, 0, 0, -s, ox + xs[j] * s0, oy + ys[j] * s0);
    const L = (key / n) | 0, ci = key % n, b = vf.bleed(L), box = b > 0 && vf.box[ci];
    if (!box) cx.fill(p);
    else if (b >= 1) cx.fillRect(box.x0 - pad, box.bot, box.x1 - box.x0 + 2 * pad, box.top - box.bot);
    else drawBleed(cx, p, box, vf.radius(L, ci), pad);
  }
  cx.setTransform(1, 0, 0, 1, 0, 0);
}

function render() {
  const vf = state.vfont;
  if (!vf) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  const W = window.innerWidth, H = window.innerHeight;
  if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
    canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
  }
  const c = composition();
  const fieldKey = [state.mode, c.Wt.toFixed(1), c.Ht.toFixed(1), state.seed, state.image && state.image.src, state.equalise, state.fit].join("|");
  if (fieldKey !== state.fieldKey) { state.field = makeField(state.mode, c.Wt, c.Ht); state.fieldKey = fieldKey; }

  const t0 = performance.now();
  // Light ink on dark paper: the letters now carry the light, so a pixel's darkness d asks for
  // 1 − d of white ink. The picture keeps its tones; only the ink flips.
  const base = state.field;
  const field = inverted() ? (x, y) => 1000 - base(x, y) : base;
  const lay = layout(vf, field, c.Wt, c.Ht, state.lines);
  const missing = [...new Set(lay.keys.filter((key) => vf.paths[key] === undefined))].sort((a, b) => a - b);
  vf.ensurePaths(missing);

  const { paper, ink } = state;
  state.last = { vf, lay, c, paper, ink };
  const S = Math.min(W / c.We, H / c.He), ox = (W - c.We * S) / 2, oy = (H - c.He * S) / 2;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = paper; ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = ink; ctx.strokeStyle = ink;
  drawLayout(ctx, lay, vf, S * dpr, (ox + c.m * S) * dpr, (oy + c.m * S) * dpr);
  if (params.has("debug")) console.log(`${lay.keys.length} letters, ${missing.length} new paths, ${(performance.now() - t0).toFixed(0)} ms`);
}

// ---------- export ----------

function download(blob, ext) {
  const name = `gewicht-${state.font}-${state.mode}-${state.lines}lines${inverted() ? "-inverted" : ""}.${ext}`;
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

// Vector export of exactly what is on screen, as ONE path (plus a background rectangle),
// so design tools get a single shape instead of thousands of objects. Each outline is
// moved and scaled into place point by point. Bleeding letters can't be written as a
// plain outline (on screen they are outline + thick round stroke, clipped), so they are
// drawn large on a hidden canvas and traced (marching squares, then simplified); full
// blocks are rectangles. All contours run the font's way round, so they merge cleanly.
function exportSVG() {
  const r = state.last;
  if (!r) return;
  const { vf, lay: { xs, ys, keys, k }, c, paper, ink } = r, n = CHARS.length;
  const out = [];
  const num = (v) => +v.toFixed(2);
  const place = (d, x, y) => { // font-unit path data → screen, y flipped
    let odd = false;
    for (const t of d.match(/[MLQCZ]|-?\d*\.?\d+(?:e[-+]?\d+)?/gi)) {
      if (t >= "A") { out.push(t); continue; }
      out.push(num(odd ? c.m + y - k * t : c.m + x + k * t)); // text area sits inside the margin
      odd = !odd;
    }
  };
  const sign = vf.outerSign();
  for (let j = 0; j < keys.length; j++) {
    const key = keys[j], L = (key / n) | 0, ci = key % n;
    if (!vf.pathD[key]) continue;
    const b = vf.bleed(L), box = b > 0 && vf.box[ci];
    if (!box) place(vf.pathD[key], xs[j], ys[j]);
    else if (b >= 1) {
      const pts = [[box.x0, box.bot], [box.x1, box.bot], [box.x1, box.top], [box.x0, box.top]]; // anticlockwise, y up
      if (sign < 0) pts.reverse();
      place("M" + pts.map((q) => q.join(",")).join("L") + "Z", xs[j], ys[j]);
    } else place(vf.traceBleed(L, ci), xs[j], ys[j]);
  }
  const d = out.join(" ").replace(/ ?([MLQCZ]) ?/g, "$1");
  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${num(c.We)}" height="${num(c.He)}" viewBox="0 0 ${num(c.We)} ${num(c.He)}">`,
    `<rect width="${num(c.We)}" height="${num(c.He)}" fill="${paper}"/>`,
    `<path fill="${ink}" fill-rule="nonzero" d="${d}"/>`,
    `</svg>`,
  ].join("\n");
  download(new Blob([svg], { type: "image/svg+xml" }), "svg");
}

// Contours of the level-128 line of an alpha grid (w × h, a 0-border all round), with
// the inside on the right-hand side on screen. Each cell's crossings are paired going
// round the cell, so every edge starts exactly one segment and segments chain into loops.
function marchingSquares(A, w, h, iso) {
  const next = new Map(), pos = new Map(), V = w * h;
  const point = (e) => {
    if (pos.has(e)) return;
    let x0, y0, x1, y1;
    if (e < V) { x0 = e % w; y0 = (e / w) | 0; x1 = x0 + 1; y1 = y0; } else { x0 = (e - V) % w; y0 = ((e - V) / w) | 0; x1 = x0; y1 = y0 + 1; }
    const a = A[y0 * w + x0], b = A[y1 * w + x1], t = (iso - a) / (b - a);
    pos.set(e, [x0 + (x1 - x0) * t + 0.5, y0 + (y1 - y0) * t + 0.5]);
  };
  const ins = [0, 0, 0, 0], E = [0, 0, 0, 0], cr = [], dir = [];
  for (let y = 0; y < h - 1; y++) for (let x = 0; x < w - 1; x++) {
    ins[0] = A[y * w + x] >= iso; ins[1] = A[y * w + x + 1] >= iso; ins[2] = A[(y + 1) * w + x + 1] >= iso; ins[3] = A[(y + 1) * w + x] >= iso;
    if (ins[0] === ins[1] && ins[1] === ins[2] && ins[2] === ins[3]) continue;
    E[0] = y * w + x; E[1] = V + y * w + x + 1; E[2] = (y + 1) * w + x; E[3] = V + y * w + x; // top, right, bottom, left
    cr.length = 0; dir.length = 0;
    for (let e = 0; e < 4; e++) if (ins[e] !== ins[(e + 1) & 3]) { cr.push(E[e]); dir.push(ins[e]); }
    for (let c = 0; c < cr.length; c++) if (dir[c]) { // leaving the inside: run back to where it entered
      const from = cr[c], to = cr[(c - 1 + cr.length) % cr.length];
      next.set(from, to); point(from); point(to);
    }
  }
  const loops = [], seen = new Set();
  for (const start of next.keys()) {
    if (seen.has(start)) continue;
    const loop = [];
    for (let e = start; e !== undefined && !seen.has(e); e = next.get(e)) { seen.add(e); loop.push(pos.get(e)); }
    if (loop.length > 2) loops.push(loop);
  }
  return loops;
}

function simplify(pts, tol) { // Ramer–Douglas–Peucker on a closed loop
  if (pts.length < 8) return pts;
  const keep = new Uint8Array(pts.length); keep[0] = 1;
  let far = 0, fd = -1;
  for (let i = 1; i < pts.length; i++) { const d = Math.hypot(pts[i][0] - pts[0][0], pts[i][1] - pts[0][1]); if (d > fd) { fd = d; far = i; } }
  keep[far] = 1;
  const stack = [[0, far], [far, pts.length]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const P = pts[a], Q = pts[b % pts.length], dx = Q[0] - P[0], dy = Q[1] - P[1], len = Math.hypot(dx, dy) || 1;
    let mi = -1, md = tol;
    for (let i = a + 1; i < b; i++) {
      const d = Math.abs((pts[i][0] - P[0]) * dy - (pts[i][1] - P[1]) * dx) / len;
      if (d > md) { md = d; mi = i; }
    }
    if (mi >= 0) { keep[mi] = 1; stack.push([a, mi], [mi, b]); }
  }
  return pts.filter((_, i) => keep[i]);
}

function exportPNG() { // drawn afresh at the export size, so it doesn't depend on the screen
  const r = state.last;
  if (!r) return;
  const { vf, lay, c, paper, ink } = r, cv = document.createElement("canvas");
  cv.width = Math.round(c.We); cv.height = Math.round(c.He);
  const cx = cv.getContext("2d");
  if (!cx) return setStatus("this export is too large for the browser");
  cx.fillStyle = paper; cx.fillRect(0, 0, cv.width, cv.height);
  cx.fillStyle = ink; cx.strokeStyle = ink;
  drawLayout(cx, lay, vf, 1, c.m, c.m);
  cv.toBlob((b) => (b ? download(b, "png") : setStatus("this export is too large for the browser")), "image/png");
}

let queued = false;
function schedule() {
  if (queued) return;
  queued = true;
  requestAnimationFrame(() => { queued = false; render(); });
}

// ---------- ui ----------

const status = $("status");
function setStatus(msg) { status.textContent = msg; }
function syncImageRow() { for (const el of document.querySelectorAll(".img-only")) el.hidden = state.mode !== "image"; }
function idleStatus() {
  syncImageRow(); syncSelects();
  const spec = FONTS.find((f) => f.id === state.font);
  if (state.mode === "image" && !state.image) return setStatus("choose an image (or drop one here)");
  const tone = state.vfont && state.vfont.tone(CHARS.map((_, ci) => (state.ignoreSpaces && IS_SPACE[ci]) || (state.ignorePunct && IS_PUNCT[ci])));
  setStatus(`${spec.note}${tone ? ` · black = ${Math.round(tone.hi * 100)} % ink` : ""} · click text to reshuffle`);
}

const fontSel = $("font");
for (const f of FONTS) fontSel.add(new Option(f.name, f.id));
fontSel.value = state.font;
$("mode").value = state.mode;
$("res").value = sliderFromLines(state.lines);
const showRes = () => { $("resn").value = state.lines; };
showRes();

// Own dropdown instead of the browser's, so it looks the same everywhere. The hidden <select>
// stays the source of truth: code reads and sets its value and listens for "change".
// A pick is a real click, so on iOS the file picker may open from it.
function customSelect(sel) {
  const wrap = document.createElement("div"), btn = document.createElement("button"), list = document.createElement("ul");
  wrap.className = "sel"; sel.before(wrap); wrap.append(sel, btn, list);
  sel.hidden = true; sel.tabIndex = -1;
  btn.type = "button"; btn.className = "sel-btn"; btn.id = sel.id + "-btn";
  btn.setAttribute("aria-haspopup", "listbox"); btn.setAttribute("aria-expanded", "false");
  const text = btn.appendChild(document.createElement("span"));
  const label = document.querySelector(`label[for="${sel.id}"]`);
  if (label) label.htmlFor = btn.id;
  list.className = "sel-list"; list.hidden = true; list.id = sel.id + "-list";
  list.setAttribute("role", "listbox"); btn.setAttribute("aria-controls", list.id);
  const items = [...sel.options].map((o, i) => {
    const li = list.appendChild(document.createElement("li"));
    li.textContent = o.text; li.id = `${sel.id}-o${i}`; li.setAttribute("role", "option");
    li.addEventListener("pointermove", () => setActive(i));
    li.addEventListener("click", () => pick(i));
    return li;
  });
  let active = 0;
  function setActive(i) {
    active = (i + items.length) % items.length;
    items.forEach((li, j) => li.classList.toggle("active", j === active));
    btn.setAttribute("aria-activedescendant", items[active].id);
    items[active].scrollIntoView({ block: "nearest" });
  }
  const isOpen = () => !list.hidden;
  function open() { list.hidden = false; btn.setAttribute("aria-expanded", "true"); setActive(sel.selectedIndex); }
  function close() { list.hidden = true; btn.setAttribute("aria-expanded", "false"); btn.removeAttribute("aria-activedescendant"); }
  function pick(i) {
    close(); btn.focus();
    sel.selectedIndex = i; sync();
    sel.dispatchEvent(new Event("change")); // also on a re-pick, so "image…" asks again
  }
  function sync() {
    text.textContent = sel.options[sel.selectedIndex]?.text ?? "";
    items.forEach((li, j) => li.setAttribute("aria-selected", String(j === sel.selectedIndex)));
  }
  btn.addEventListener("click", () => (isOpen() ? close() : open()));
  btn.addEventListener("keydown", (e) => {
    const k = e.key;
    if (!isOpen()) {
      if (["ArrowDown", "ArrowUp", "Enter", " "].includes(k)) { e.preventDefault(); open(); }
      return;
    }
    if (k === "ArrowDown") setActive(active + 1);
    else if (k === "ArrowUp") setActive(active - 1);
    else if (k === "Home") setActive(0);
    else if (k === "End") setActive(items.length - 1);
    else if (k === "Enter" || k === " ") pick(active);
    else if (k === "Escape") close();
    else if (k === "Tab") { close(); return; }
    else return;
    e.preventDefault();
  });
  document.addEventListener("pointerdown", (e) => { if (isOpen() && !wrap.contains(e.target)) close(); });
  sync();
  return sync;
}
const selects = [customSelect(fontSel), customSelect($("mode"))];
function syncSelects() { for (const f of selects) f(); }

async function selectFont(id) {
  state.font = id; store.set("font", id);
  const spec = FONTS.find((f) => f.id === id);
  setStatus(`loading ${spec.name}…`);
  try {
    const vf = await loadFont(spec);
    if (state.font !== id) return;
    state.vfont = vf;
    if (params.has("debug")) window.vf = vf;
    idleStatus();
    schedule();
  } catch (e) {
    if (state.font === id) setStatus(`could not load ${spec.name}`);
    console.error(e);
  }
}

$("eq").checked = state.equalise;
$("export-svg").addEventListener("click", exportSVG);
$("export-png").addEventListener("click", exportPNG);
// advanced: export height and margin, in export pixels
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
    el.value = v; state[key] = v; store.set(key, v); schedule();
  });
}
for (const key of ["ink", "paper"]) {
  $(key).value = state[key];
  $(key).addEventListener("input", (e) => { state[key] = e.target.value; store.set(key, state[key]); schedule(); });
}
$("swap").addEventListener("click", () => {
  [state.ink, state.paper] = [state.paper, state.ink];
  for (const key of ["ink", "paper"]) { $(key).value = state[key]; store.set(key, state[key]); }
  schedule();
});
for (const [id, key] of [["ign-space", "ignoreSpaces"], ["ign-punct", "ignorePunct"]]) {
  $(id).checked = state[key];
  $(id).addEventListener("change", (e) => { state[key] = e.target.checked; store.set(key, state[key] ? "1" : "0"); idleStatus(); schedule(); });
}
const fitBtns = [...$("fit").querySelectorAll("button")];
function syncFit() { for (const b of fitBtns) b.setAttribute("aria-checked", String(b.value === state.fit)); }
for (const b of fitBtns) b.addEventListener("click", () => { state.fit = b.value; store.set("fit", state.fit); syncFit(); schedule(); });
syncFit();
$("eq").addEventListener("change", (e) => { state.equalise = e.target.checked; store.set("equalise", state.equalise ? "1" : "0"); schedule(); });
$("res").addEventListener("input", (e) => {
  const l = linesFromSlider(+e.target.value);
  if (l === state.lines) return;
  state.lines = l; store.set("lines", l); showRes(); schedule();
});
// or type the number of lines (Enter or leaving the field applies it)
$("resn").addEventListener("change", (e) => {
  const l = Math.round(Math.min(MAX_LINES, Math.max(MIN_LINES, +e.target.value || state.lines)));
  state.lines = l; store.set("lines", l);
  $("res").value = sliderFromLines(l); showRes(); schedule();
});
$("resn").addEventListener("keydown", (e) => { if (e.key === "Enter") e.target.blur(); });
fontSel.addEventListener("change", (e) => selectFont(e.target.value));

$("mode").addEventListener("change", (e) => {
  const m = e.target.value;
  state.mode = m;
  if (m !== "image") store.set("mode", m);
  idleStatus(); schedule();
  // Desktop browsers open the picker straight away. iOS Safari does not count a <select>
  // change as a tap, so there the "choose…" button (a real <label for=file>) does it.
  if (m === "image") try { $("file").click(); } catch {}
});
$("file").addEventListener("change", (e) => {
  const f = e.target.files && e.target.files[0];
  if (f) useImage(f);
  e.target.value = "";
});

function useImage(file) {
  const img = new Image();
  img.onload = () => {
    if (state.image) URL.revokeObjectURL(state.image.src);
    state.image = img; state.mode = "image"; $("mode").value = "image";
    idleStatus(); schedule();
  };
  img.onerror = () => setStatus("could not read that image");
  img.src = URL.createObjectURL(file);
}
window.addEventListener("dragover", (e) => e.preventDefault());
window.addEventListener("drop", (e) => {
  e.preventDefault();
  const f = [...(e.dataTransfer?.files || [])].find((x) => x.type.startsWith("image/"));
  if (f) useImage(f);
});

canvas.addEventListener("click", () => { state.seed = (Math.random() * 2 ** 31) | 0; schedule(); });

const panel = $("panel"), toggle = $("toggle");
function setOpen(open) {
  panel.hidden = !open; toggle.textContent = open ? "×" : "≡";
  toggle.setAttribute("aria-expanded", String(open)); store.set("open", open ? "1" : "0");
}
setOpen(store.get("open") !== "0");
toggle.addEventListener("click", () => setOpen(panel.hidden));

let resizeTimer;
window.addEventListener("resize", () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(schedule, 60); });

selectFont(state.font);
