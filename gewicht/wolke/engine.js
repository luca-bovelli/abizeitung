// Wolke engine: a list of items (words, names, phrases; never wrapped) is packed as a
// word cloud over a tone image, and every letter gets its own weight so that the
// picture, seen slightly out of focus, matches the image as closely as it can.
//
// 1. Featured items go first, as large as their importance says (± a nudge), placed and
//    turned (0, +90, −90) where the image is smooth at the scale of their letters, since
//    a letter can only show one tone.
// 2. Filler is dropped in at shrinking sizes, each size filling only part of the free
//    space, and pushed against its neighbours. Collisions are tested against each
//    letter's real silhouette in three bands (descender, x-height body, ascender), so
//    small words tuck into the room above lowercase letters and between ascenders.
// 3. What is left is typeset in rows (then columns, then slightly smaller rows) at the
//    smallest size; each run of words is stretched to close the gap at its end.
// 4. Weights: the rendered picture and the image are compared through a blur, and each
//    letter in turn takes the weight that lowers the difference most (direct binary
//    search, the best known halftoning method, with letters as the "pixels"). Because
//    the real letter shapes are rendered, shape counts, not just darkness, and gaps are
//    made up for by the neighbours.
// 5. Refinement swaps and replaces filler words where that improves the match.
//
// Every letter keeps the advance it was given when its word was placed, so changing its
// weight never moves anything: the width axis takes up the difference. Weights live on
// Anybody's condensing diagonal (wght 100→900 with wdth 100→50) and are shown at the
// width that keeps the letter's advance.

import * as hb from "../hb/hbjs.js";

export const NL = 33; // weight levels along the diagonal
const NA = 17; // levels kept as bitmaps (every other one; odd levels blend two)
const WD = [50, 62.5, 75, 87.5, 100, 112.5, 125, 137.5, 150];
const ATLAS_EM = 40; // atlas pixels per em
export const LEAD = 1.45; // line pitch of the smallest rows, in x-heights
export const axesAt = (l) => { const t = l / (NL - 1); return [100 + 800 * t, 100 - 50 * t]; };

export function rng(a) {
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------- font ----------

export class Font {
  constructor(buffer) {
    this.face = new hb.Face(new hb.Blob(buffer));
    this.font = new hb.Font(this.face);
    this.upem = this.face.upem;
    this.cur = "";
    this.data = new Map();
    this.paths = new Map();
    this.setVar(...axesAt(16));
    const E = (ch) => this.font.glyphExtents(this.font.nominalGlyph(ch.codePointAt(0)) ?? 0);
    this.xh = E("x").yBearing; this.cap = E("H").yBearing; this.asc = E("l").yBearing;
    const p = E("p"); this.desc = -(p.yBearing + p.height);
  }
  setVar(wg, wd) {
    const key = wg.toFixed(3) + "," + wd.toFixed(3);
    if (key === this.cur) return;
    this.font.setVariations([new hb.Variation("wght", wg), new hb.Variation("wdth", wd)]);
    this.cur = key;
  }
  has(ch) { const g = this.font.nominalGlyph(ch.codePointAt(0)); return g !== undefined && g !== null && g !== 0; }

  // Per character: advances on the diagonal and over the whole weight × width plane,
  // bitmaps of every other diagonal level (with summed-area tables, so any rectangle's
  // ink can be read in constant time), ink per level, and the silhouette bands.
  ensure(chars) {
    const fresh = [...new Set(chars)].filter((ch) => !this.data.has(ch) && this.has(ch));
    if (!fresh.length) return;
    const F = this.font, U = this.upem;
    const cs = fresh.map((ch) => ({
      ch, gid: F.nominalGlyph(ch.codePointAt(0)), advD: new Float32Array(NL), advT: new Float32Array(NL * 9),
      inkD: new Float32Array(NL), covD: new Float32Array(NL), d: new Array(NA),
      x0: Infinity, x1: -Infinity, y0: Infinity, y1: -Infinity,
    }));
    for (let l = 0; l < NL; l++) {
      const [wg, wd] = axesAt(l);
      for (let j = 0; j < 9; j++) { this.setVar(wg, WD[j]); for (const c of cs) c.advT[l * 9 + j] = F.glyphHAdvance(c.gid); }
      this.setVar(wg, wd);
      for (const c of cs) {
        c.advD[l] = F.glyphHAdvance(c.gid);
        if (l % 2) continue;
        c.d[l / 2] = F.glyphToPath(c.gid) || "";
        const e = F.glyphExtents(c.gid);
        if (e && e.width > 0) {
          c.x0 = Math.min(c.x0, e.xBearing); c.x1 = Math.max(c.x1, e.xBearing + e.width);
          c.y0 = Math.min(c.y0, e.yBearing + e.height); c.y1 = Math.max(c.y1, e.yBearing);
        }
      }
    }
    const sa = ATLAS_EM / U, xhB = this.xh * 1.04, baseB = -0.025 * U;
    for (const c of cs) {
      c.minAdv = Math.min(...c.advD);
      if (!isFinite(c.x0)) { c.empty = true; c.bands = []; this.data.set(c.ch, c); continue; }
      c.bx0 = Math.min(0, c.x0) - 30; c.bx1 = Math.max(Math.max(...c.advD), c.x1) + 30;
      c.by0 = c.y0 - 30; c.by1 = c.y1 + 30;
      const aw = (c.aw = Math.ceil((c.bx1 - c.bx0) * sa)), ah = (c.ah = Math.ceil((c.by1 - c.by0) * sa));
      const cv = document.createElement("canvas"); cv.width = aw * NA; cv.height = ah;
      const cx = cv.getContext("2d", { willReadFrequently: true });
      for (let a = 0; a < NA; a++) {
        if (!c.d[a]) continue;
        cx.setTransform(sa, 0, 0, -sa, a * aw - c.bx0 * sa, c.by1 * sa);
        cx.fill(new Path2D(c.d[a]));
      }
      const px = cx.getImageData(0, 0, aw * NA, ah).data, W1 = aw + 1;
      c.sat = [];
      const band = [0, 1, 2].map(() => ({ h0: Infinity, h1: -Infinity, a: Infinity, b: -Infinity }));
      const half = 0.5 / sa;
      for (let a = 0; a < NA; a++) {
        const S = new Float32Array(W1 * (ah + 1));
        let ink = 0;
        const adv = c.advD[2 * a];
        for (let y = 0; y < ah; y++) {
          let row = 0;
          for (let x = 0; x < aw; x++) {
            const v = px[(y * aw * NA + a * aw + x) * 4 + 3] / 255;
            row += v; ink += v;
            S[(y + 1) * W1 + x + 1] = S[y * W1 + x + 1] + row;
            if (v > 0.25) {
              const fx = c.bx0 + (x + 0.5) / sa, fy = c.by1 - (y + 0.5) / sa;
              const B = band[fy < baseB ? 0 : fy > xhB ? 2 : 1];
              B.h0 = Math.min(B.h0, fy - half); B.h1 = Math.max(B.h1, fy + half);
              B.a = Math.min(B.a, (fx - half) / adv); B.b = Math.max(B.b, (fx + half) / adv);
            }
          }
        }
        c.sat.push(S);
        c.inkD[2 * a] = ink / (sa * sa);
      }
      for (let l = 1; l < NL; l += 2) c.inkD[l] = (c.inkD[l - 1] + c.inkD[l + 1]) / 2;
      const body = band[1];
      if (isFinite(body.a)) { body.a = Math.min(0, body.a); body.b = Math.max(1, body.b); body.h0 = Math.min(body.h0, 0); }
      c.bands = band.filter((B) => isFinite(B.a));
      this.data.set(c.ch, c);
    }
    for (const c of cs) for (let l = 0; l < NL; l++) c.covD[l] = c.empty ? 0 : c.inkD[l] / (c.advD[l] * LEAD * this.xh);
  }
  // the width that gives letter c at level l the advance A (clamped to the axis)
  wdth(c, l, A) {
    const t = c.advT, o = l * 9;
    if (A <= t[o]) return WD[0];
    for (let j = 0; j < 8; j++) if (A <= t[o + j + 1]) return WD[j] + 12.5 * ((A - t[o + j]) / (t[o + j + 1] - t[o + j] || 1));
    return WD[8];
  }
  feasible(c, l, A) { const o = l * 9; return A >= c.advT[o] * 0.995 && A <= c.advT[o + 8] * 1.005; }
  path(c, l, A) {
    const wq = Math.round(this.wdth(c, l, A) * 4) / 4, key = c.gid + "|" + l + "|" + wq;
    let p = this.paths.get(key);
    if (!p) {
      this.setVar(axesAt(l)[0], wq);
      const d = this.font.glyphToPath(c.gid) || "";
      p = { d, p2: d ? new Path2D(d) : null };
      this.paths.set(key, p);
    }
    return p;
  }
}

// ---------- occupancy: one cell per layout unit, with 16×16 block counts ----------

class Occ {
  constructor(W, H) {
    this.W = W; this.H = H; this.a = new Uint8Array(W * H);
    this.bw = Math.ceil(W / 16); this.bh = Math.ceil(H / 16); this.c = new Uint16Array(this.bw * this.bh);
    this.used = 0;
  }
  free(x0, y0, x1, y1) {
    if (x0 < 0 || y0 < 0 || x1 > this.W || y1 > this.H) return false;
    const X0 = Math.floor(x0), Y0 = Math.floor(y0), X1 = Math.ceil(x1), Y1 = Math.ceil(y1);
    if (X1 <= X0 || Y1 <= Y0) return true;
    for (let by = Y0 >> 4; by <= (Y1 - 1) >> 4; by++) for (let bx = X0 >> 4; bx <= (X1 - 1) >> 4; bx++) {
      if (!this.c[by * this.bw + bx]) continue;
      const cx0 = Math.max(X0, bx << 4), cx1 = Math.min(X1, (bx + 1) << 4), cy0 = Math.max(Y0, by << 4), cy1 = Math.min(Y1, (by + 1) << 4);
      if (cx1 - cx0 === 16 && cy1 - cy0 === 16) return false;
      for (let y = cy0; y < cy1; y++) { const r = y * this.W; for (let x = cx0; x < cx1; x++) if (this.a[r + x]) return false; }
    }
    return true;
  }
  mark(x0, y0, x1, y1, v) {
    const X0 = Math.max(0, Math.floor(x0)), Y0 = Math.max(0, Math.floor(y0)), X1 = Math.min(this.W, Math.ceil(x1)), Y1 = Math.min(this.H, Math.ceil(y1));
    for (let y = Y0; y < Y1; y++) {
      const r = y * this.W, b = (y >> 4) * this.bw;
      for (let x = X0; x < X1; x++) {
        if (this.a[r + x] === v) continue;
        this.a[r + x] = v; const d = v ? 1 : -1;
        this.c[b + (x >> 4)] += d; this.used += d;
      }
    }
  }
  at(x, y) { x |= 0; y |= 0; return x < 0 || y < 0 || x >= this.W || y >= this.H ? 1 : this.a[y * this.W + x]; }
}

// ---------- small image helpers ----------

function boxBlur(src, w, h, r) { // mean over a (2r+1)² window, edges averaged over what's there
  const tmp = new Float32Array(w * h), out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    let acc = 0, n = 0; const o = y * w;
    for (let x = 0; x < Math.min(w, r); x++) { acc += src[o + x]; n++; }
    for (let x = 0; x < w; x++) {
      if (x + r < w) { acc += src[o + x + r]; n++; }
      if (x - r - 1 >= 0) { acc -= src[o + x - r - 1]; n--; }
      tmp[o + x] = acc / n;
    }
  }
  for (let x = 0; x < w; x++) {
    let acc = 0, n = 0;
    for (let y = 0; y < Math.min(h, r); y++) { acc += tmp[y * w + x]; n++; }
    for (let y = 0; y < h; y++) {
      if (y + r < h) { acc += tmp[(y + r) * w + x]; n++; }
      if (y - r - 1 >= 0) { acc -= tmp[(y - r - 1) * w + x]; n--; }
      out[y * w + x] = acc / n;
    }
  }
  return out;
}
function satOf(g, w, h) {
  const S = new Float64Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y++) { let row = 0; for (let x = 0; x < w; x++) { row += g[y * w + x]; S[(y + 1) * (w + 1) + x + 1] = S[y * (w + 1) + x + 1] + row; } }
  return S;
}
function gauss1(sigma) {
  const r = Math.max(1, Math.ceil(3 * sigma)), k = new Float32Array(2 * r + 1);
  let s = 0;
  for (let i = -r; i <= r; i++) s += k[i + r] = Math.exp((-i * i) / (2 * sigma * sigma));
  for (let i = 0; i < k.length; i++) k[i] /= s;
  return k;
}
function blurG(src, w, h, k) { // separable, zero outside
  const r = (k.length - 1) >> 1, tmp = new Float32Array(w * h), out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let a = 0; const lo = Math.max(-r, -x), hi = Math.min(r, w - 1 - x);
    for (let t = lo; t <= hi; t++) a += k[t + r] * src[y * w + x + t];
    tmp[y * w + x] = a;
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let a = 0; const lo = Math.max(-r, -y), hi = Math.min(r, h - 1 - y);
    for (let t = lo; t <= hi; t++) a += k[t + r] * tmp[(y + t) * w + x];
    out[y * w + x] = a;
  }
  return out;
}
// integral of a summed-area table at a fractional position (exact for a pixel image)
function satAt(S, w, h, x, y) {
  x = x < 0 ? 0 : x > w ? w : x; y = y < 0 ? 0 : y > h ? h : y;
  const W1 = w + 1, xi = x >= w ? w - 1 : x | 0, yi = y >= h ? h - 1 : y | 0, tx = x - xi, ty = y - yi, i = yi * W1 + xi;
  const a = S[i], b = S[i + 1], c = S[i + W1], d = S[i + W1 + 1];
  return a + (b - a) * tx + (c - a) * ty + (a - b - c + d) * tx * ty;
}

// perceived lightness L* (0..100) of a linear luminance, and back
const Lstar = (Y) => (Y > 0.008856 ? 116 * Math.cbrt(Y) - 16 : 903.3 * Y);
const Ylin = (L) => (L > 8 ? ((L + 16) / 116) ** 3 : L / 903.3);

export const variant = (text, mode) => (mode === "upper" ? text.toUpperCase() : mode === "lower" ? text.toLowerCase() : text);

const yieldNow = () => new Promise((r) => setTimeout(r, 0));

// ---------- the cloud ----------

export class Cloud {
  // o: { font, Wt, Ht (layout units), g (grid cell), dark (Float32 Wg×Hg, 0..1), items [{text, imp}],
  //      fillers [text], P (params), seed, onProgress(stage, frac), shouldStop() }
  constructor(o) {
    Object.assign(this, o);
    const F = this.font, P = this.P;
    this.rnd = rng(o.seed);
    this.Wg = Math.ceil(this.Wt / this.g); this.Hg = Math.ceil(this.Ht / this.g);
    const clean = (t) => [...t.replace(/\s+/g, " ").trim()].filter((ch) => ch === " " || F.has(ch)).join("");
    this.items = this.items.map((it) => ({ ...it, text: clean(it.text) })).filter((it) => it.text).sort((a, b) => b.imp - a.imp);
    this.fillers = this.fillers.map(clean).filter(Boolean);
    // featured items may repeat as filler too (small); short ones plug small holes
    this.fillers = this.fillers.concat(this.items.map((it) => it.text));
    const all = [...this.items.map((i) => i.text), ...this.fillers].join(" ");
    F.ensure([...new Set([...all, ...all.toUpperCase(), ...all.toLowerCase(), " "])]);
    this.space = F.data.get(" ");
    // the darkest and lightest ink share text can reach on average, letters weighted by use
    let iLo = 0, iHi = 0, aLo = 0, aHi = 0;
    for (const ch of all) {
      const c = F.data.get(ch);
      if (!c || c.empty) continue;
      iLo += c.inkD[0]; aLo += c.advD[0] * LEAD * F.xh; iHi += c.inkD[NL - 1]; aHi += c.advD[NL - 1] * LEAD * F.xh;
    }
    this.lo = iLo / aLo; this.hi = 0.95 * (iHi / aHi);
    const N = this.Wg * this.Hg;
    this.T = new Float32Array(N);
    for (let i = 0; i < N; i++) this.T[i] = this.inkFor(this.dark[i], this.lo, this.hi);
    this.tau2 = (P.tol * (this.hi - this.lo)) ** 2;
    this.pitch = this.Ht / P.lines;
    this.Emin = ((this.pitch / LEAD) * F.upem) / F.xh;
    this.occ = new Occ(Math.ceil(this.Wt), Math.ceil(this.Ht));
    this.words = [];
    this.varCache = new Map();
    this.queue = []; this.recent = [];
  }

  // The ink share that shows tone v (0 = least ink, 1 = most) when the text there can give
  // between lo and hi: v is spread evenly over the lightness the eye sees (L*), not over
  // linear light, so the few steps text can make are spent where they are visible.
  inkFor(v, lo, hi) {
    if (this.P.inverted) { const a = Lstar(lo), b = Lstar(hi); return Ylin(a + (b - a) * v); }
    const a = Lstar(1 - lo), b = Lstar(1 - hi);
    return 1 - Ylin(a + (b - a) * v);
  }
  // ----- sampling -----
  sampleT(x, y) {
    const g = this.g, w = this.Wg, h = this.Hg;
    const fx = Math.min(w - 1, Math.max(0, x / g - 0.5)), fy = Math.min(h - 1, Math.max(0, y / g - 0.5));
    const x0 = fx | 0, y0 = fy | 0, x1 = Math.min(w - 1, x0 + 1), y1 = Math.min(h - 1, y0 + 1), tx = fx - x0, ty = fy - y0, T = this.T;
    const a = T[y0 * w + x0] + (T[y0 * w + x1] - T[y0 * w + x0]) * tx, b = T[y1 * w + x0] + (T[y1 * w + x1] - T[y1 * w + x0]) * tx;
    return a + (b - a) * ty;
  }
  // summed-area table of the image's variance inside letter-sized windows (radius r grid cells)
  varSat(r) {
    if (!this.varCache.has(r)) {
      const w = this.Wg, h = this.Hg, T = this.T, T2 = T.map((v) => v * v);
      const m = boxBlur(T, w, h, r), m2 = boxBlur(T2, w, h, r), V = new Float32Array(w * h);
      for (let i = 0; i < V.length; i++) V[i] = Math.max(0, m2[i] - m[i] * m[i]);
      this.varCache.set(r, satOf(V, w, h));
    }
    return this.varCache.get(r);
  }
  meanVar(S, x0, y0, x1, y1) {
    const g = this.g, w = this.Wg, h = this.Hg;
    const X0 = Math.max(0, Math.floor(x0 / g)), Y0 = Math.max(0, Math.floor(y0 / g)), X1 = Math.min(w, Math.ceil(x1 / g)), Y1 = Math.min(h, Math.ceil(y1 / g));
    const n = (X1 - X0) * (Y1 - Y0);
    if (n <= 0) return 0;
    const W1 = w + 1;
    return (S[Y1 * W1 + X1] - S[Y0 * W1 + X1] - S[Y1 * W1 + X0] + S[Y0 * W1 + X0]) / n;
  }
  detailRadius(E) { return Math.max(1, Math.round((0.3 * E) / this.g)); }

  // ----- words -----
  word(text, E, o, stretch = 1) {
    const F = this.font, letters = [];
    for (const ch of text) { const c = F.data.get(ch); if (c) letters.push({ c, l: 16, A: c.advD[16] * stretch, s: 0 }); }
    const w = { text, E, k: E / F.upem, o, letters, stretch, X0: 0, Y0: 0, len: 0 };
    this.relayout(w);
    return w;
  }
  relayout(w) {
    let s = 0;
    for (const L of w.letters) { L.s = s; s += L.A * w.k; }
    w.len = s;
    let s0 = Infinity, s1 = -Infinity, h0 = Infinity, h1 = -Infinity;
    for (const L of w.letters) for (const b of L.c.bands) {
      s0 = Math.min(s0, L.s + b.a * L.A * w.k); s1 = Math.max(s1, L.s + b.b * L.A * w.k);
      h0 = Math.min(h0, b.h0 * w.k); h1 = Math.max(h1, b.h1 * w.k);
    }
    if (!isFinite(s0)) { s0 = 0; s1 = w.len; h0 = 0; h1 = this.font.xh * w.k; }
    Object.assign(w, { s0, s1, h0, h1 });
  }
  box(w) { // bbox size on the page
    return w.o === 0 ? [w.s1 - w.s0, w.h1 - w.h0] : [w.h1 - w.h0, w.s1 - w.s0];
  }
  anchor(w, bx, by) { // put the bbox's top-left corner at (bx, by)
    if (w.o === 0) { w.X0 = bx - w.s0; w.Y0 = by + w.h1; }
    else if (w.o === 1) { w.X0 = bx - w.h0; w.Y0 = by - w.s0; }
    else { w.X0 = bx + w.h1; w.Y0 = by + w.s1; }
  }
  bbox(w) {
    if (w.o === 0) return [w.X0 + w.s0, w.Y0 - w.h1, w.X0 + w.s1, w.Y0 - w.h0];
    if (w.o === 1) return [w.X0 + w.h0, w.Y0 + w.s0, w.X0 + w.h1, w.Y0 + w.s1];
    return [w.X0 - w.h1, w.Y0 - w.s1, w.X0 - w.h0, w.Y0 - w.s0];
  }
  toPage(w, s, h) {
    if (w.o === 0) return [w.X0 + s, w.Y0 - h];
    if (w.o === 1) return [w.X0 + h, w.Y0 + s];
    return [w.X0 - h, w.Y0 - s];
  }
  rects(w, pad, fn) { // silhouette rectangles on the page; stops early if fn returns false
    const k = w.k;
    for (const L of w.letters) for (const b of L.c.bands) {
      const s0 = L.s + b.a * L.A * k - pad, s1 = L.s + b.b * L.A * k + pad, h0 = b.h0 * k - pad, h1 = b.h1 * k + pad;
      let r;
      if (w.o === 0) r = fn(w.X0 + s0, w.Y0 - h1, w.X0 + s1, w.Y0 - h0);
      else if (w.o === 1) r = fn(w.X0 + h0, w.Y0 + s0, w.X0 + h1, w.Y0 + s1);
      else r = fn(w.X0 - h1, w.Y0 - s1, w.X0 - h0, w.Y0 - s0);
      if (r === false) return false;
    }
    return true;
  }
  pad(w) { return this.P.spacing * w.E + 0.3; }
  fits(w) { const p = this.pad(w); return this.rects(w, p, (a, b, c, d) => this.occ.free(a, b, c, d)); }
  place(w, kind) { w.kind = kind; this.rects(w, 0, (a, b, c, d) => this.occ.mark(a, b, c, d, 1)); this.words.push(w); }
  unmark(w) { this.rects(w, 0, (a, b, c, d) => this.occ.mark(a, b, c, d, 0)); }
  remark(w) { this.rects(w, 0, (a, b, c, d) => this.occ.mark(a, b, c, d, 1)); }
  bestLevel(c, t) {
    let best = 16, e = Infinity;
    for (let l = 0; l < NL; l++) { const d = Math.abs(c.covD[l] - t); if (d < e) { e = d; best = l; } }
    return best;
  }
  // first guess of each letter's weight from the tone under it; advances follow
  estimate(w, keepStart = true) {
    const hc = this.font.xh * 0.5 * w.k, start = this.toPage(w, 0, 0);
    for (let it = 0; it < 2; it++) {
      for (const L of w.letters) {
        if (L.c.empty) continue;
        const [x, y] = this.toPage(w, L.s + (L.A * w.k) / 2, hc);
        L.l = this.bestLevel(L.c, this.sampleT(x, y));
        L.A = L.c.advD[L.l] * w.stretch;
      }
      this.relayout(w);
    }
    if (keepStart) { // reading start stays where it was
      const [x, y] = this.toPage(w, 0, 0);
      w.X0 += start[0] - x; w.Y0 += start[1] - y;
    }
  }
  setStretch(w, f) { w.stretch = f; for (const L of w.letters) L.A = L.c.advD[L.l] * f; this.relayout(w); }

  // ----- filler queue -----
  fillerText(i) {
    while (this.queue.length <= i) {
      const order = this.fillers.map((t) => t);
      for (let j = order.length - 1; j > 0; j--) { const m = (this.rnd() * (j + 1)) | 0; [order[j], order[m]] = [order[m], order[j]]; }
      for (const t of order) this.queue.push(this.caseOf(t));
    }
    return this.queue[i];
  }
  take(i) { this.queue.splice(i, 1); }
  caseOf(t) {
    const m = this.P.caseMode;
    if (m !== "mixed") return variant(t, m);
    const r = this.rnd();
    return variant(t, r < 0.5 ? "typed" : r < 0.8 ? "upper" : "lower");
  }

  // ----- 1. featured items -----
  placeFeatured() {
    const F = this.font, P = this.P, items = this.items.filter((it) => it.imp > 0).map((it) => ({ ...it, scale: 1, tries: 0 }));
    if (!items.length) return;
    const natural = (t) => [...t].reduce((s, ch) => s + (F.data.get(ch)?.advD[16] || 0), 0) / F.upem;
    const Etop = Math.min((P.topSpan * Math.max(this.Wt, this.Ht)) / natural(items[0].text), this.Ht * 0.4);
    this.featuredMinE = Infinity;
    for (const it of items) {
      const E = Math.max(this.Emin * 1.3, it.scale * Etop * Math.pow(it.imp / items[0].imp, P.gamma));
      const variants = P.caseMode === "mixed" ? [...new Set(["typed", "upper", "lower"].map((m) => variant(it.text, m)))] : [variant(it.text, P.caseMode)];
      const cands = [];
      variants.forEach((v, vi) => {
        for (const o of [0, 1, -1]) for (const f of [0.87, 1, 1.15]) {
          const w = this.word(v, E * f, o), [bw, bh] = this.box(w);
          if (bw > this.Wt || bh > this.Ht) continue;
          const S = this.varSat(this.detailRadius(E * f)), step = Math.max(this.g, 0.2 * E * f);
          const pen = 3 * Math.log(f) ** 2 + (o ? 0.8 * (1 - P.rot) : 0) + (vi ? 0.15 : 0);
          for (let by = 0; by + bh <= this.Ht; by += step) for (let bx = 0; bx + bw <= this.Wt; bx += step) {
            cands.push({ v, o, f, bx, by, bw, bh, score: this.meanVar(S, bx, by, bx + bw, by + bh) / this.tau2 + pen + 0.3 * this.rnd() });
          }
        }
      });
      cands.sort((a, b) => a.score - b.score);
      let placed = false;
      for (let i = 0; i < Math.min(cands.length, 4000) && !placed; i++) {
        const c = cands[i], w = this.word(c.v, E * c.f, c.o);
        this.anchor(w, c.bx, c.by); this.estimate(w, false);
        const along = c.o === 0 ? c.bw : c.bh; // keep the length that was scored
        this.setStretch(w, Math.min(1.2, Math.max(0.85, (w.stretch * along) / (w.s1 - w.s0))));
        this.anchor(w, c.bx, c.by);
        if (this.fits(w)) { this.place(w, "top"); this.featuredMinE = Math.min(this.featuredMinE, w.E); placed = true; }
      }
      if (!placed && E * 0.8 > this.Emin * 1.3 && ++it.tries < 4) { it.scale *= 0.8; items.splice(items.indexOf(it) + 1, 0, it); } // no room: a bit smaller
    }
  }

  // ----- 2. filler at shrinking sizes -----
  // Each size only takes part of the free space (variety), and only where the image is
  // smooth enough at the scale of its letters; smaller sizes get what is left.
  async cascade() {
    const P = this.P;
    let E = Math.min((this.featuredMinE || Infinity) * 0.8, this.Emin * 2.6);
    const scales = [];
    while (E > this.Emin * 1.18) { scales.push(E); E *= 0.82; }
    for (let si = 0; si < scales.length; si++) {
      const free0 = this.occ.W * this.occ.H - this.occ.used;
      await this.scatter(scales[si], P.variety * 0.45 * free0, 2.5, true, (f) => this.onProgress?.("placing", (si + f) / scales.length));
      if (this.shouldStop?.()) return;
    }
  }
  // drop words of size ~E at random free spots, push each against its neighbours
  async scatter(Es, goal, tries, smoothOnly, progress) {
    const P = this.P, rnd = this.rnd, S = smoothOnly && this.varSat(this.detailRadius(Es));
    const free0 = this.occ.W * this.occ.H - this.occ.used;
    const attempts = Math.ceil((free0 / (4 * Es * Es)) * tries);
    let filled = 0, t0 = performance.now();
    for (let a = 0; a < attempts && filled < goal; a++) {
      if (performance.now() - t0 > 40) { progress?.(a / attempts); await yieldNow(); t0 = performance.now(); if (this.shouldStop?.()) return; }
      const x = rnd() * this.Wt, y = rnd() * this.Ht;
      if (this.occ.at(x, y)) continue;
      // filling gaps: several candidates, shortest first, both ways round
      let cands;
      if (smoothOnly) cands = [[(rnd() * 6) | 0, rnd() < P.rot ? (rnd() < 0.5 ? 1 : -1) : 0]];
      else {
        const idx = [0, 1, 2, 3, 4, 5, 6, 7].sort((p, q) => this.fillerText(p).length - this.fillerText(q).length);
        const turn = rnd() < 0.5 ? 1 : -1, first = rnd() < P.rot ? turn : 0, second = first ? 0 : P.rot > 0 ? turn : null;
        cands = [];
        for (const qi of idx.slice(0, 6)) { cands.push([qi, first]); if (second !== null) cands.push([qi, second]); }
      }
      for (const [qi, o] of cands) {
        const w = this.word(this.fillerText(qi), Es * (smoothOnly ? 0.9 + 0.2 * rnd() : 1), o);
        let [bw, bh] = this.box(w);
        this.anchor(w, x - bw / 2, y - bh / 2); this.estimate(w, false);
        [bw, bh] = this.box(w);
        if (bw > this.Wt || bh > this.Ht) continue;
        const cx = Math.min(this.Wt - bw / 2, Math.max(bw / 2, x)), cy = Math.min(this.Ht - bh / 2, Math.max(bh / 2, y));
        this.anchor(w, cx - bw / 2, cy - bh / 2);
        // bigger words need smoother ground: the allowance shrinks with the letter size
        if (S && this.meanVar(S, ...this.bbox(w)) > (this.tau2 * this.Emin) / Es) continue;
        let ok = this.fits(w);
        if (!ok) { // slide along the reading direction
          for (const d of [0.15, -0.15, 0.3, -0.3, 0.45, -0.45]) {
            const dx = w.o === 0 ? d * bw : 0, dy = w.o === 0 ? 0 : d * bh;
            this.anchor(w, cx - bw / 2 + dx, cy - bh / 2 + dy);
            if (this.fits(w)) { ok = true; break; }
          }
        }
        if (!ok) continue;
        this.slide(w);
        this.place(w, "fill"); this.take(qi);
        filled += bw * bh;
        break;
      }
    }
  }
  slide(w) { // push against a neighbour: one random direction, then one across it
    const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]], first = (this.rnd() * 4) | 0;
    const across = first < 2 ? 2 + ((this.rnd() * 2) | 0) : (this.rnd() * 2) | 0;
    for (const di of [first, across]) {
      const [dx, dy] = dirs[di];
      let moved = 0;
      for (let step = w.E; step >= w.E / 16; step /= 2) {
        while (moved + step <= 2.5 * w.E) {
          w.X0 += dx * step; w.Y0 += dy * step;
          if (this.fits(w)) moved += step;
          else { w.X0 -= dx * step; w.Y0 -= dy * step; break; }
        }
      }
    }
  }

  // ----- 3. rows (o = 0) or columns (o = ±1) at one size -----
  async rows(E, vertical, stage) {
    const F = this.font, k = E / F.upem, pitch = LEAD * F.xh * k;
    const along = vertical ? this.Ht : this.Wt, across = vertical ? this.Wt : this.Ht;
    const ascK = Math.max(F.asc, F.cap) * k, descK = F.desc * k, sp = this.space.advD[16] * k, step = pitch * 0.3;
    const lines = Math.floor((across - ascK - descK) / pitch) + 1, off = (across - ascK - descK - (lines - 1) * pitch) / 2;
    for (let li = 0; li < lines; li++) {
      const a = off + li * pitch; // where this line's band starts (across)
      const o = vertical ? (this.rnd() < 0.5 ? 1 : -1) : 0;
      const setStart = (w, s) => {
        if (o === 0) { w.X0 = s; w.Y0 = a + ascK; }
        else if (o === 1) { w.X0 = a + descK; w.Y0 = s; }
        else { w.X0 = a + ascK; w.Y0 = along - s; }
      };
      let s = 0, seg = [];
      const probe = (s0) => { // is the start of the line free at all? (a short stub of body)
        const p = this.P.spacing * E + 0.3, len = 0.35 * E, b0 = a + ascK - F.xh * k, b1 = a + ascK;
        if (o === 0) return this.occ.free(s0 - p, b0 - p, s0 + len + p, b1 + p);
        const x0 = o === 1 ? a + descK : a + ascK - F.xh * k, y0 = o === 1 ? s0 : along - s0 - len;
        return this.occ.free(x0 - p, y0 - p, x0 + F.xh * k + p, y0 + len + p);
      };
      while (s < along - E) {
        if (!probe(s)) { this.justify(seg, sp, setStart); seg = []; s += step; continue; }
        let placed = null;
        for (let t = 0; t < 8 && !placed; t++) {
          const w = this.word(this.fillerText(t), E, o);
          setStart(w, s); this.estimate(w);
          if (s + w.len > along) continue;
          if (this.fits(w)) { placed = w; this.take(t); }
        }
        if (placed) { this.place(placed, "row"); placed.slot = { s, a }; seg.push(placed); s += placed.len + sp; }
        else { this.justify(seg, sp, setStart); seg = []; s += step; }
      }
      this.justify(seg, sp, setStart);
      if ((li & 3) === 0) { this.onProgress?.(stage, li / lines); await yieldNow(); if (this.shouldStop?.()) return; }
    }
  }
  // stretch a run of words (widths only: the width axis absorbs it) to close the gap after it
  justify(seg, sp, setStart) {
    if (!seg.length) return;
    const s0 = seg[0].slot.s, orig = seg.map((w) => [w.stretch, w.X0, w.Y0]);
    for (const w of seg) this.unmark(w);
    for (const f of [1.3, 1.22, 1.15, 1.1, 1.06, 1.03]) {
      let s = s0, ok = true;
      for (const w of seg) { this.setStretch(w, orig[seg.indexOf(w)][0] * f); setStart(w, s); w.slot.s = s; s += w.len + sp * f; if (!this.fits(w)) { ok = false; break; } }
      if (ok) { for (const w of seg) this.remark(w); return; }
    }
    seg.forEach((w, i) => { this.setStretch(w, orig[i][0]); w.X0 = orig[i][1]; w.Y0 = orig[i][2]; this.remark(w); });
  }

  // ----- 3b. inflate: every word grows into the free space around it, if it can -----
  async inflate(stage) {
    const order = this.words.map((_, i) => i);
    for (let i = order.length - 1; i > 0; i--) { const j = (this.rnd() * (i + 1)) | 0; [order[i], order[j]] = [order[j], order[i]]; }
    let t0 = performance.now(), grown = 0;
    for (let n = 0; n < order.length; n++) {
      const wi = order[n], w = this.words[wi], max = w.kind === "top" ? 1.15 : 1.3;
      const [x0, y0, x1, y1] = this.bbox(w), anchors = [[0.5, 0.5], [0, 0], [1, 0], [0, 1], [1, 1]];
      this.unmark(w);
      let done = false;
      for (const f of [1.3, 1.2, 1.12, 1.06]) {
        if (f > max) continue;
        const g = this.word(w.text, w.E * f, w.o, w.stretch);
        for (const [ax, ay] of anchors) {
          const [bw, bh] = this.box(g);
          this.anchor(g, x0 + (x1 - x0) * ax - bw * ax, y0 + (y1 - y0) * ay - bh * ay);
          this.estimate(g, false);
          const [cw, ch] = this.box(g);
          this.anchor(g, x0 + (x1 - x0) * ax - cw * ax, y0 + (y1 - y0) * ay - ch * ay);
          if (this.fits(g)) { g.kind = w.kind; g.slot = w.slot; this.remark(g); this.words[wi] = g; done = true; grown++; break; }
        }
        if (done) break;
      }
      if (!done) this.remark(w);
      if (performance.now() - t0 > 40) { this.onProgress?.(stage, n / order.length); await yieldNow(); t0 = performance.now(); if (this.shouldStop?.()) return; }
    }
    this.grown = grown;
  }
  // how much of the area the text could cover at full weight, against tight rows
  packing() {
    const N = this.Wg * this.Hg, hi = new Float32Array(N), W = this.Wg;
    for (const ll of this.LL) {
      const n = ll.gw * ll.gh, b = this.levelMask(ll, ll.feas[ll.feas.length - 1], new Float32Array(n));
      for (let j = 0; j < ll.gh; j++) for (let i = 0; i < ll.gw; i++) hi[(ll.gy0 + j) * W + ll.gx0 + i] += b[j * ll.gw + i];
    }
    let s = 0; for (let i = 0; i < N; i++) s += hi[i];
    return s / N / (this.hi / 0.95);
  }

  // ----- 4. weights: blurred-error descent -----
  prepareLetters() {
    const g = this.g, sa = ATLAS_EM / this.font.upem;
    this.LL = [];
    for (const w of this.words) {
      w.ll = [];
      for (const L of w.letters) {
        if (L.c.empty) continue;
        const ll = this.letterRegion(w, L, g, sa);
        if (ll) { w.ll.push(ll); this.LL.push(ll); }
      }
    }
  }
  letterRegion(w, L, g, sa) {
    const c = L.c, k = w.k, ext = L.A / c.minAdv, fx0 = c.bx0 * ext, fx1 = c.bx1 * ext, fy0 = c.by0, fy1 = c.by1;
    let ox, oy;
    if (w.o === 0) { ox = w.X0 + L.s; oy = w.Y0; } else if (w.o === 1) { ox = w.X0; oy = w.Y0 + L.s; } else { ox = w.X0; oy = w.Y0 - L.s; }
    let X0, X1, Y0, Y1;
    if (w.o === 0) { X0 = ox + fx0 * k; X1 = ox + fx1 * k; Y0 = oy - fy1 * k; Y1 = oy - fy0 * k; }
    else if (w.o === 1) { X0 = ox + fy0 * k; X1 = ox + fy1 * k; Y0 = oy + fx0 * k; Y1 = oy + fx1 * k; }
    else { X0 = ox - fy1 * k; X1 = ox - fy0 * k; Y0 = oy - fx1 * k; Y1 = oy - fx0 * k; }
    const gx0 = Math.max(0, Math.floor(X0 / g)), gx1 = Math.min(this.Wg, Math.ceil(X1 / g));
    const gy0 = Math.max(0, Math.floor(Y0 / g)), gy1 = Math.min(this.Hg, Math.ceil(Y1 / g));
    const gw = gx1 - gx0, gh = gy1 - gy0;
    if (gw <= 0 || gh <= 0) return null;
    // font-unit interval of every column and row (which one maps to x depends on the turn)
    const colF = new Float32Array(2 * gw), rowF = new Float32Array(2 * gh);
    for (let i = 0; i < gw; i++) {
      const a = (gx0 + i) * g, b = a + g;
      if (w.o === 0) { colF[2 * i] = (a - ox) / k; colF[2 * i + 1] = (b - ox) / k; }
      else if (w.o === 1) { colF[2 * i] = (a - ox) / k; colF[2 * i + 1] = (b - ox) / k; }
      else { colF[2 * i] = (ox - b) / k; colF[2 * i + 1] = (ox - a) / k; }
    }
    for (let j = 0; j < gh; j++) {
      const a = (gy0 + j) * g, b = a + g;
      if (w.o === 0) { rowF[2 * j] = (oy - b) / k; rowF[2 * j + 1] = (oy - a) / k; }
      else if (w.o === 1) { rowF[2 * j] = (a - oy) / k; rowF[2 * j + 1] = (b - oy) / k; }
      else { rowF[2 * j] = (oy - b) / k; rowF[2 * j + 1] = (oy - a) / k; }
    }
    // for o = 0 columns carry x and rows carry y; turned, columns carry y and rows x
    const xF = w.o === 0 ? colF : rowF, yF = w.o === 0 ? rowF : colF;
    const ay = new Float32Array(yF.length); // atlas rows (y down), independent of weight
    for (let i = 0; i < yF.length; i += 2) { ay[i] = (c.by1 - yF[i + 1]) * sa; ay[i + 1] = (c.by1 - yF[i]) * sa; }
    const feas = [];
    for (let l = 0; l < NL; l++) if (this.font.feasible(c, l, L.A)) feas.push(l);
    if (!feas.length) feas.push(L.l);
    if (!feas.includes(L.l)) L.l = feas.reduce((b, l) => (Math.abs(l - L.l) < Math.abs(b - L.l) ? l : b), feas[0]);
    return { w, L, c, gx0, gy0, gw, gh, xF, ay, turned: w.o !== 0, sa, feas, mask: null };
  }
  maskInto(ll, l, out) {
    const { c, gw, gh, xF, ay, turned, sa } = ll, r = c.advD[l] / ll.L.A, aw = c.aw, ah = c.ah;
    const a0 = l >> 1, blend = l & 1, S0 = c.sat[a0], S1 = blend ? c.sat[a0 + 1] : null;
    for (let j = 0; j < gh; j++) for (let i = 0; i < gw; i++) {
      const xi = turned ? j : i, yi = turned ? i : j;
      const x0 = (xF[2 * xi] * r - c.bx0) * sa, x1 = (xF[2 * xi + 1] * r - c.bx0) * sa, y0 = ay[2 * yi], y1 = ay[2 * yi + 1];
      const area = (x1 - x0) * (y1 - y0);
      let v = satAt(S0, aw, ah, x1, y1) - satAt(S0, aw, ah, x0, y1) - satAt(S0, aw, ah, x1, y0) + satAt(S0, aw, ah, x0, y0);
      if (S1) v = 0.5 * (v + satAt(S1, aw, ah, x1, y1) - satAt(S1, aw, ah, x0, y1) - satAt(S1, aw, ah, x1, y0) + satAt(S1, aw, ah, x0, y0));
      out[j * gw + i] = area > 0 ? Math.min(1, v / area) : 0;
    }
    return out;
  }
  // The tone scale, now that the layout is known: around every point, the lightest and the
  // darkest ink the letters placed there can give (all at their lightest / heaviest weight,
  // gaps included), averaged over a few line pitches. Black asks for the darkest the text
  // there can do, white for the lightest, so nothing saturates and detail survives.
  retarget() {
    this.mtmp = this.mtmp || new Float32Array(4096);
    const N = this.Wg * this.Hg, lo = new Float32Array(N), hi = new Float32Array(N), W = this.Wg;
    for (const ll of this.LL) {
      const n = ll.gw * ll.gh, a = this.levelMask(ll, ll.feas[0], new Float32Array(n)), b = this.levelMask(ll, ll.feas[ll.feas.length - 1], new Float32Array(n));
      for (let j = 0; j < ll.gh; j++) for (let i = 0; i < ll.gw; i++) { const o = (ll.gy0 + j) * W + ll.gx0 + i; lo[o] += a[j * ll.gw + i]; hi[o] += b[j * ll.gw + i]; }
    }
    const k = gauss1(Math.max(1, (this.P.range * this.pitch) / this.g));
    const L = blurG(lo, this.Wg, this.Hg, k), H = blurG(hi, this.Wg, this.Hg, k), one = blurG(new Float32Array(N).fill(1), this.Wg, this.Hg, k);
    // detail finer than the smallest letters can't be drawn, only turned into noise
    const dk = this.P.presmooth > 0 ? blurG(this.dark, this.Wg, this.Hg, gauss1(Math.max(0.5, (this.P.presmooth * this.pitch) / this.g))) : this.dark;
    const dn = this.P.presmooth > 0 ? blurG(new Float32Array(N).fill(1), this.Wg, this.Hg, gauss1(Math.max(0.5, (this.P.presmooth * this.pitch) / this.g))) : null;
    for (let i = 0; i < N; i++) {
      const l = L[i] / one[i], h = Math.max(l, (0.97 * H[i]) / one[i]); // edges: average over what is inside
      this.T[i] = this.inkFor(dn ? dk[i] / dn[i] : dk[i], l, h);
    }
  }
  // Every letter's ink at each of the 17 bitmap levels, computed once (bytes); odd levels
  // are the average of their neighbours.
  levelMask(ll, l, out) {
    const n = ll.gw * ll.gh;
    if (!ll.mc) {
      ll.mc = new Uint8Array(NA * n);
      if (this.mtmp.length < n) this.mtmp = new Float32Array(n);
      for (let a = 0; a < NA; a++) {
        this.maskInto(ll, 2 * a, this.mtmp);
        for (let i = 0; i < n; i++) ll.mc[a * n + i] = Math.round(this.mtmp[i] * 255);
      }
    }
    const mc = ll.mc, a = l >> 1, o = a * n;
    if (l & 1) for (let i = 0; i < n; i++) out[i] = (mc[o + i] + mc[o + n + i]) / 510;
    else for (let i = 0; i < n; i++) out[i] = mc[o + i] / 255;
    return out;
  }
  initOptimiser() {
    const N = this.Wg * this.Hg;
    this.retarget();
    this.R = new Float32Array(N);
    for (const ll of this.LL) this.addMask(ll, ll.mask = this.levelMask(ll, ll.L.l, new Float32Array(ll.gw * ll.gh)), 1, true);
    const sigma = Math.max(0.6, (this.P.blur * this.pitch) / this.g);
    this.kA = gauss1(sigma * Math.SQRT2); this.kB = gauss1(sigma);
    const X = new Float32Array(N);
    for (let i = 0; i < N; i++) X[i] = this.R[i] - this.T[i];
    this.C = blurG(X, this.Wg, this.Hg, this.kA);
    this.buf = new Float32Array(4096); this.dbuf = new Float32Array(4096); this.tbuf = new Float32Array(4096);
  }
  addMask(ll, m, sign, onlyR) {
    const W = this.Wg;
    for (let j = 0; j < ll.gh; j++) for (let i = 0; i < ll.gw; i++) this.R[(ll.gy0 + j) * W + ll.gx0 + i] += sign * m[j * ll.gw + i];
  }
  loss() { // ‖blur(R − T)‖² per grid cell
    const N = this.Wg * this.Hg, X = new Float32Array(N);
    for (let i = 0; i < N; i++) X[i] = this.R[i] - this.T[i];
    const B = blurG(X, this.Wg, this.Hg, this.kB);
    let s = 0; for (let i = 0; i < N; i++) s += B[i] * B[i];
    return s / N;
  }
  grow(n) { if (this.buf.length < n) { this.buf = new Float32Array(n); this.dbuf = new Float32Array(n); this.tbuf = new Float32Array(n); } }
  // change in loss if this letter's ink changed by D (region-sized): 2⟨C, D⟩ + ⟨D, Ka∗D⟩
  delta(ll, D) {
    const { gw, gh, gx0, gy0 } = ll, W = this.Wg, C = this.C, k = this.kA, r = (k.length - 1) >> 1, tmp = this.tbuf;
    let lin = 0;
    for (let j = 0; j < gh; j++) { const o = (gy0 + j) * W + gx0; for (let i = 0; i < gw; i++) lin += C[o + i] * D[j * gw + i]; }
    for (let j = 0; j < gh; j++) for (let i = 0; i < gw; i++) {
      let a = 0; const lo = Math.max(-r, -i), hi = Math.min(r, gw - 1 - i), o = j * gw + i;
      for (let t = lo; t <= hi; t++) a += k[t + r] * D[o + t];
      tmp[o] = a;
    }
    let q = 0;
    for (let j = 0; j < gh; j++) for (let i = 0; i < gw; i++) {
      const d = D[j * gw + i];
      if (d === 0) continue;
      let a = 0; const lo = Math.max(-r, -j), hi = Math.min(r, gh - 1 - j);
      for (let t = lo; t <= hi; t++) a += k[t + r] * tmp[(j + t) * gw + i];
      q += d * a;
    }
    return 2 * lin + q;
  }
  apply(ll, D) { // R += D, C += Ka∗D
    const { gw, gh, gx0, gy0 } = ll, W = this.Wg, H = this.Hg, k = this.kA, r = (k.length - 1) >> 1;
    for (let j = 0; j < gh; j++) for (let i = 0; i < gw; i++) this.R[(gy0 + j) * W + gx0 + i] += D[j * gw + i];
    const ew = gw + 2 * r, eh = gh + 2 * r, h = new Float32Array(ew * gh);
    for (let j = 0; j < gh; j++) for (let i = 0; i < ew; i++) {
      let a = 0; const x = i - r;
      const lo = Math.max(-r, x - (gw - 1)), hi = Math.min(r, x);
      for (let t = lo; t <= hi; t++) a += k[t + r] * D[j * gw + x - t];
      h[j * ew + i] = a;
    }
    for (let j = 0; j < eh; j++) {
      const Y = gy0 + j - r;
      if (Y < 0 || Y >= H) continue;
      const y = j - r, lo = Math.max(-r, y - (gh - 1)), hi = Math.min(r, y);
      for (let i = 0; i < ew; i++) {
        const X = gx0 + i - r;
        if (X < 0 || X >= W) continue;
        let a = 0;
        for (let t = lo; t <= hi; t++) a += k[t + r] * h[(y - t) * ew + i];
        this.C[Y * W + X] += a;
      }
    }
  }
  // try other weights for one letter; keep the best if it lowers the loss
  visit(ll) {
    const n = ll.gw * ll.gh;
    this.grow(n);
    const m1 = this.buf, D = this.dbuf, m0 = ll.mask, L = ll.L, feas = ll.feas;
    let cur = L.l, bestL = cur, bestD = 0, gain = 0;
    for (let round = 0; round < 3; round++) {
      let moved = false;
      for (const step of [-8, -4, -2, -1, 1, 2, 4, 8]) {
        const l = cur + step;
        if (l < 0 || l >= NL || l === L.l || !feas.includes(l)) continue;
        this.levelMask(ll, l, m1);
        for (let i = 0; i < n; i++) D[i] = m1[i] - m0[i];
        const d = this.delta(ll, D);
        if (d < bestD - 1e-12) { bestD = d; bestL = l; moved = true; }
      }
      if (!moved || Math.abs(bestL - cur) <= 1) break;
      cur = bestL;
    }
    if (bestL !== L.l) {
      const m = this.levelMask(ll, bestL, new Float32Array(n));
      for (let i = 0; i < n; i++) D[i] = m[i] - m0[i];
      this.apply(ll, D);
      ll.mask = m; L.l = bestL; gain = bestD;
    }
    return gain;
  }
  async optimise(sweeps, stage) {
    for (let s = 0; s < sweeps; s++) {
      const order = this.LL.map((_, i) => i);
      for (let i = order.length - 1; i > 0; i--) { const j = (this.rnd() * (i + 1)) | 0; [order[i], order[j]] = [order[j], order[i]]; }
      let changed = 0, t0 = performance.now();
      for (let i = 0; i < order.length; i++) {
        if (this.visit(this.LL[order[i]]) < 0) changed++;
        if (performance.now() - t0 > 40) {
          this.onProgress?.(stage, (s + i / order.length) / sweeps);
          await yieldNow(); t0 = performance.now();
          if (this.shouldStop?.()) return;
        }
      }
      if (changed < this.LL.length * 0.01) break;
    }
  }

  // ----- 5. refinement: swap or replace filler words where it helps -----
  async refine(ms, stage) {
    const movable = this.words.filter((w) => w.kind !== "top");
    if (movable.length < 2) return;
    const t0 = performance.now();
    let tries = 0, kept = 0, tick = performance.now();
    while (performance.now() - t0 < ms) {
      tries++;
      const w1 = movable[(this.rnd() * movable.length) | 0];
      let w2 = null;
      if (this.rnd() < 0.5) {
        for (let t = 0; t < 12 && !w2; t++) {
          const c = movable[(this.rnd() * movable.length) | 0];
          if (c !== w1 && Math.abs(c.E - w1.E) < 0.02 * w1.E && (c.o === 0) === (w1.o === 0) && c.len < w1.len * 1.3 && c.len > w1.len / 1.3) w2 = c;
        }
      }
      const res = w2 ? this.trySwap(w1, w2) : this.tryReplace(w1);
      if (res) { kept++; if (res.w1) movable[movable.indexOf(w1)] = res.w1; if (res.w2) movable[movable.indexOf(w2)] = res.w2; }
      if (performance.now() - tick > 40) {
        this.onProgress?.(stage, (performance.now() - t0) / ms, kept);
        await yieldNow(); tick = performance.now();
        if (this.shouldStop?.()) return;
      }
    }
    this.refineStats = { tries, kept };
  }
  // a new word with this text in w's slot: same start, size, turn and length
  inSlot(w, text) {
    const n = this.word(text, w.E, w.o);
    const [sx, sy] = this.toPage(w, 0, 0); // reading start of the old word's baseline
    n.X0 = w.X0; n.Y0 = w.Y0;
    this.estimate(n);
    const f = (n.stretch * w.len) / n.len;
    if (f < 0.8 || f > 1.3) return null;
    this.setStretch(n, f);
    const [nx, ny] = this.toPage(n, 0, 0);
    n.X0 += sx - nx; n.Y0 += sy - ny;
    n.kind = w.kind;
    return n;
  }
  trySwap(w1, w2) {
    const n1 = this.inSlot(w1, w2.text), n2 = n1 && this.inSlot(w2, w1.text);
    if (!n2) return null;
    return this.exchange([w1, w2], [n1, n2]) ? { w1: n1, w2: n2 } : null;
  }
  tryReplace(w1) {
    const n1 = this.inSlot(w1, this.caseOf(this.fillers[(this.rnd() * this.fillers.length) | 0]));
    if (!n1 || n1.text === w1.text) return null;
    return this.exchange([w1], [n1]) ? { w1: n1 } : null;
  }
  // swap old words for new ones if they fit and the picture gets closer; else undo
  exchange(olds, news) {
    for (const w of olds) this.unmark(w);
    let ok = true;
    for (const n of news) { if (!this.fits(n)) { ok = false; break; } this.remark(n); }
    if (!ok) { for (const n of news) this.unmark(n); for (const w of olds) this.remark(w); return false; }
    // snapshot R and C around the words, then apply and polish
    const r = (this.kA.length - 1) >> 1, snaps = [];
    olds.forEach((w, i) => {
      const a = this.bbox(w), b = this.bbox(news[i]), g = this.g, m = r + 2 + Math.ceil((0.4 * w.E) / g);
      const X0 = Math.max(0, Math.floor(Math.min(a[0], b[0]) / g) - m), Y0 = Math.max(0, Math.floor(Math.min(a[1], b[1]) / g) - m);
      const X1 = Math.min(this.Wg, Math.ceil(Math.max(a[2], b[2]) / g) + m), Y1 = Math.min(this.Hg, Math.ceil(Math.max(a[3], b[3]) / g) + m);
      const R = [], C = [];
      for (let y = Y0; y < Y1; y++) { R.push(this.R.slice(y * this.Wg + X0, y * this.Wg + X1)); C.push(this.C.slice(y * this.Wg + X0, y * this.Wg + X1)); }
      snaps.push({ X0, Y0, R, C });
    });
    const gaSa = ATLAS_EM / this.font.upem;
    let total = 0;
    for (const w of olds) for (const ll of w.ll) {
      const n = ll.gw * ll.gh; this.grow(n);
      for (let i = 0; i < n; i++) this.dbuf[i] = -ll.mask[i];
      total += this.delta(ll, this.dbuf); this.apply(ll, this.dbuf);
    }
    const added = [];
    for (const nw of news) {
      nw.ll = [];
      for (const L of nw.letters) {
        if (L.c.empty) continue;
        const ll = this.letterRegion(nw, L, this.g, gaSa);
        if (!ll) continue;
        ll.mask = this.levelMask(ll, L.l, new Float32Array(ll.gw * ll.gh));
        this.grow(ll.gw * ll.gh);
        total += this.delta(ll, ll.mask); this.apply(ll, ll.mask);
        nw.ll.push(ll); added.push(ll);
      }
    }
    for (let p = 0; p < 2; p++) for (const ll of added) total += this.visit(ll);
    if (total < 0) {
      for (const w of olds) { const i = this.words.indexOf(w); this.words[i] = news[olds.indexOf(w)]; }
      const gone = new Set(olds.flatMap((w) => w.ll));
      this.LL = this.LL.filter((ll) => !gone.has(ll)).concat(added);
      return true;
    }
    for (const s of snaps.reverse()) s.R.forEach((row, j) => { this.R.set(row, (s.Y0 + j) * this.Wg + s.X0); this.C.set(s.C[j], (s.Y0 + j) * this.Wg + s.X0); });
    for (const n of news) this.unmark(n);
    for (const w of olds) this.remark(w);
    return false;
  }

  async run() {
    const T = (this.times = {}), stop = () => this.shouldStop?.();
    let t = performance.now();
    const lap = (k) => { const n = performance.now(); T[k] = Math.round(n - t); t = n; };
    this.placeFeatured(); lap("featured");
    this.onProgress?.("placing", 0); await yieldNow(); if (stop()) return false;
    await this.cascade(); lap("cascade"); if (stop()) return false;
    await this.rows(this.Emin, false, "rows"); lap("rows"); if (stop()) return false;
    await this.rows(this.Emin, true, "columns"); lap("columns"); if (stop()) return false;
    // holes the row grid missed: scattered words at the smallest size, then a bit smaller
    await this.scatter(this.Emin, Infinity, 8, false, (f) => this.onProgress?.("gaps", f / 3)); lap("gaps1"); if (stop()) return false;
    if (this.P.gapFill) {
      await this.rows(this.Emin * 0.8, false, "gaps"); lap("rows2"); if (stop()) return false;
      await this.scatter(this.Emin * 0.8, Infinity, 8, false, (f) => this.onProgress?.("gaps", (1 + f) / 3)); lap("gaps2"); if (stop()) return false;
      await this.scatter(this.Emin * 0.65, Infinity, 8, false, (f) => this.onProgress?.("gaps", (2 + f) / 3)); lap("gaps3"); if (stop()) return false;
    }
    await this.inflate("gaps"); lap("inflate"); if (stop()) return false;
    this.fillRatio = this.occ.used / (this.occ.W * this.occ.H);
    this.onLayout?.();
    this.prepareLetters(); this.initOptimiser(); lap("prepare");
    this.packed = this.packing();
    this.loss0 = this.loss();
    await this.optimise(4, "weights"); lap("weights"); if (stop()) return false;
    this.loss1 = this.loss();
    this.onLayout?.();
    if (this.P.refineMs > 0) {
      await this.refine(this.P.refineMs, "refining"); if (stop()) return false;
      await this.optimise(2, "weights"); lap("refine");
    }
    this.loss2 = this.loss();
    return true;
  }

  // ----- drawing -----
  // affine (font units → page) for one letter: [a, b, c, d, e, f] as in canvas setTransform
  letterMatrix(w, L) {
    const k = w.k;
    if (w.o === 0) return [k, 0, 0, -k, w.X0 + L.s, w.Y0];
    if (w.o === 1) return [0, k, k, 0, w.X0, w.Y0 + L.s];
    return [0, -k, -k, 0, w.X0, w.Y0 - L.s];
  }
  draw(cx, s, ox, oy) { // s = output pixels per layout unit, (ox, oy) = where the text area starts
    for (const w of this.words) for (const L of w.letters) {
      if (L.c.empty) continue;
      const p = this.font.path(L.c, L.l, L.A);
      if (!p.p2) continue;
      const [a, b, c, d, e, f] = this.letterMatrix(w, L);
      cx.setTransform(s * a, s * b, s * c, s * d, ox + s * e, oy + s * f);
      cx.fill(p.p2);
    }
    cx.setTransform(1, 0, 0, 1, 0, 0);
  }
  svgPath(s, ox, oy) {
    const out = [], num = (v) => +v.toFixed(2);
    for (const w of this.words) for (const L of w.letters) {
      if (L.c.empty) continue;
      const p = this.font.path(L.c, L.l, L.A);
      if (!p.d) continue;
      const [a, b, c, d, e, f] = this.letterMatrix(w, L);
      let x = null;
      for (const t of p.d.match(/[MLQCZ]|-?\d*\.?\d+(?:e[-+]?\d+)?/gi)) {
        if (t >= "A") { out.push(t); continue; }
        if (x === null) { x = +t; continue; }
        const y = +t;
        out.push(num(ox + s * (a * x + c * y + e)), num(oy + s * (b * x + d * y + f)));
        x = null;
      }
    }
    return out.join(" ").replace(/ ?([MLQCZ]) ?/g, "$1");
  }
}
