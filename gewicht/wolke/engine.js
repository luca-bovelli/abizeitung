// Gewicht Wolke engine: packs a word list into a dense, non-uniform word cloud over a
// tone image, orienting and sizing words to preserve fine image detail, matching 2D
// letter shapes to the photo, and optimising every letter's individual weight via fast
// Direct Binary Search (DBS) on the exact rasterised variable-font outlines.

import * as hb from "../hb/hbjs.js";

export const NL = 33; // pure variable-font weight levels (wght 100→900, wdth 112→50)
const NA = 17; // stored bitmap levels (every other level; odd levels blend neighbours)
const WD = [50, 62.5, 75, 87.5, 100, 112.5, 125, 137.5, 150];
const ATLAS_EM = 36; // atlas pixels per em
export const LEAD = 1.45; // reference line pitch in x-heights for Emin sizing

// Diagonal along Anybody's weight × width plane:
// l = 0: wght 100, wdth 112 (~4% ink, compact advances for tight packing!)
// l = 32: wght 900, wdth 50 (~78% ink, maximum pure-font coverage).
// Note: DBS & justification still use the full wdth 50..150 range via advT!
export const axesAt = (l) => {
  const t = l / (NL - 1);
  return [100 + 800 * t, 122 - 72 * t];
};

export function rng(a) {
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------- small image helpers ----------

function satOf(g, w, h) {
  const S = new Float64Array((w + 1) * (h + 1));
  const W1 = w + 1;
  for (let y = 0; y < h; y++) {
    let row = 0;
    const ry = y * w, sy0 = y * W1, sy1 = sy0 + W1;
    for (let x = 0; x < w; x++) {
      row += g[ry + x];
      S[sy1 + x + 1] = S[sy0 + x + 1] + row;
    }
  }
  return S;
}

function satAt(S, w, h, x, y) {
  x = x < 0 ? 0 : x > w ? w : x;
  y = y < 0 ? 0 : y > h ? h : y;
  const W1 = w + 1;
  const xi = x >= w ? w - 1 : x | 0, yi = y >= h ? h - 1 : y | 0;
  const tx = x - xi, ty = y - yi, i = yi * W1 + xi;
  const a = S[i], b = S[i + 1], c = S[i + W1], d = S[i + W1 + 1];
  return a + (b - a) * tx + (c - a) * ty + (a - b - c + d) * tx * ty;
}

function gauss1(sigma) {
  const r = Math.max(1, Math.ceil(3 * sigma));
  const k = new Float32Array(2 * r + 1);
  let s = 0;
  for (let i = -r; i <= r; i++) s += k[i + r] = Math.exp((-i * i) / (2 * sigma * sigma));
  for (let i = 0; i < k.length; i++) k[i] /= s;
  return k;
}

function blurG(src, w, h, k, clamp = false) {
  const r = (k.length - 1) >> 1;
  const tmp = new Float32Array(w * h), out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const o = y * w;
    for (let x = 0; x < w; x++) {
      let a = 0;
      if (clamp) {
        for (let t = -r; t <= r; t++) {
          const xx = x + t;
          a += k[t + r] * src[o + (xx < 0 ? 0 : xx >= w ? w - 1 : xx)];
        }
      } else {
        const lo = -r > -x ? -r : -x, hi = r < w - 1 - x ? r : w - 1 - x;
        for (let t = lo; t <= hi; t++) a += k[t + r] * src[o + x + t];
      }
      tmp[o + x] = a;
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let a = 0;
      if (clamp) {
        for (let t = -r; t <= r; t++) {
          const yy = y + t;
          a += k[t + r] * tmp[(yy < 0 ? 0 : yy >= h ? h - 1 : yy) * w + x];
        }
      } else {
        const lo = -r > -y ? -r : -y, hi = r < h - 1 - y ? r : h - 1 - y;
        for (let t = lo; t <= hi; t++) a += k[t + r] * tmp[(y + t) * w + x];
      }
      out[y * w + x] = a;
    }
  }
  return out;
}

function perlin2(seed) {
  const rnd = rng(seed), p = new Uint8Array(512), perm = [...Array(256).keys()];
  for (let i = 255; i > 0; i--) { const j = (rnd() * (i + 1)) | 0; [perm[i], perm[j]] = [perm[j], perm[i]]; }
  for (let i = 0; i < 512; i++) p[i] = perm[i & 255];
  const fade = (t) => t * t * t * (t * (t * 6 - 15) + 10);
  const grad = (h, x, y) => {
    switch (h & 7) {
      case 0: return x + y; case 1: return -x + y; case 2: return x - y; case 3: return -x - y;
      case 4: return x; case 5: return -x; case 6: return y; default: return -y;
    }
  };
  return (x, y) => {
    const X = Math.floor(x), Y = Math.floor(y), xf = x - X, yf = y - Y, xi = X & 255, yi = Y & 255;
    const u = fade(xf), v = fade(yf);
    const aa = p[p[xi] + yi], ab = p[p[xi] + yi + 1], ba = p[p[xi + 1] + yi], bb = p[p[xi + 1] + yi + 1];
    const x1 = grad(aa, xf, yf) + u * (grad(ba, xf - 1, yf) - grad(aa, xf, yf));
    const x2 = grad(ab, xf, yf - 1) + u * (grad(bb, xf - 1, yf - 1) - grad(ab, xf, yf - 1));
    return x1 + v * (x2 - x1);
  };
}

const Lstar = (Y) => (Y > 0.008856 ? 116 * Math.cbrt(Y) - 16 : 903.3 * Y);
const Ylin = (L) => (L > 8 ? ((L + 16) / 116) ** 3 : L / 903.3);
export const variant = (text, mode) => (mode === "upper" ? text.toUpperCase() : mode === "lower" ? text.toLowerCase() : text);
const yieldNow = () => new Promise((r) => setTimeout(r, 0));

// ---------- Font (100% pure variable-font outlines) ----------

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
    this.xh = E("x").yBearing;
    this.cap = E("H").yBearing;
    this.asc = E("l").yBearing;
    const p = E("p");
    this.desc = -(p.yBearing + p.height);
  }

  setVar(wg, wd) {
    const key = wg.toFixed(2) + "," + wd.toFixed(2);
    if (key === this.cur) return;
    this.font.setVariations([new hb.Variation("wght", wg), new hb.Variation("wdth", wd)]);
    this.cur = key;
  }

  has(ch) {
    const g = this.font.nominalGlyph(ch.codePointAt(0));
    return g !== undefined && g !== null && g !== 0;
  }

  ensure(chars) {
    const fresh = [...new Set(chars)].filter((ch) => !this.data.has(ch) && this.has(ch));
    if (!fresh.length) return;
    const F = this.font, U = this.upem;
    const cs = fresh.map((ch) => ({
      ch,
      gid: F.nominalGlyph(ch.codePointAt(0)),
      advD: new Float32Array(NL),
      advT: new Float32Array(NL * 9),
      inkD: new Float32Array(NL),
      covD: new Float32Array(NL),
      d: new Array(NA),
      x0: Infinity, x1: -Infinity, y0: Infinity, y1: -Infinity,
    }));

    for (let l = 0; l < NL; l++) {
      const [wg, wd] = axesAt(l);
      for (let j = 0; j < 9; j++) {
        this.setVar(wg, WD[j]);
        for (const c of cs) c.advT[l * 9 + j] = F.glyphHAdvance(c.gid);
      }
      this.setVar(wg, wd);
      for (const c of cs) {
        c.advD[l] = F.glyphHAdvance(c.gid);
        if (l % 2) continue;
        c.d[l >> 1] = F.glyphToPath(c.gid) || "";
        const e = F.glyphExtents(c.gid);
        if (e && e.width > 0) {
          c.x0 = Math.min(c.x0, e.xBearing);
          c.x1 = Math.max(c.x1, e.xBearing + e.width);
          c.y0 = Math.min(c.y0, e.yBearing + e.height);
          c.y1 = Math.max(c.y1, e.yBearing);
        }
      }
    }

    const sa = ATLAS_EM / U, xhB = this.xh * 1.04, baseB = -0.025 * U;
    const cv = document.createElement("canvas");
    const cx = cv.getContext("2d", { willReadFrequently: true });

    for (const c of cs) {
      c.minAdv = Math.min(...c.advD);
      if (!isFinite(c.x0)) {
        c.empty = true;
        // Reserve the inner core of a space so gap-fillers never wedge a word through
        // the middle of a multi-word item (e.g. "Big D King")!
        c.bands = [{ a: 0.12, b: 0.88, h0: this.xh * 0.15, h1: this.xh * 0.85 }];
        this.data.set(c.ch, c);
        continue;
      }
      c.bx0 = Math.min(0, c.x0) - 20;
      c.bx1 = Math.max(Math.max(...c.advD), c.x1) + 20;
      c.by0 = c.y0 - 20;
      c.by1 = c.y1 + 20;
      const aw = (c.aw = Math.ceil((c.bx1 - c.bx0) * sa));
      const ah = (c.ah = Math.ceil((c.by1 - c.by0) * sa));
      cv.width = aw * NA; cv.height = ah;
      cx.setTransform(1, 0, 0, 1, 0, 0);
      cx.clearRect(0, 0, cv.width, ah);
      cx.fillStyle = "#000";

      for (let a = 0; a < NA; a++) {
        if (!c.d[a]) continue;
        cx.setTransform(sa, 0, 0, -sa, a * aw - c.bx0 * sa, c.by1 * sa);
        cx.fill(new Path2D(c.d[a]));
      }
      const px = cx.getImageData(0, 0, aw * NA, ah).data;
      const W1 = aw + 1;
      c.sat = new Array(NA);
      const band = [0, 1, 2].map(() => ({ h0: Infinity, h1: -Infinity, a: Infinity, b: -Infinity }));
      const half = 0.5 / sa;
      for (let a = 0; a < NA; a++) {
        const S = new Float32Array(W1 * (ah + 1));
        let ink = 0;
        const adv = c.advD[2 * a];
        for (let y = 0; y < ah; y++) {
          let row = 0;
          const rowBase = y * aw * NA + a * aw;
          for (let x = 0; x < aw; x++) {
            const v = px[(rowBase + x) * 4 + 3] / 255;
            row += v; ink += v;
            S[(y + 1) * W1 + x + 1] = S[y * W1 + x + 1] + row;
            if (v > 0.25 && a >= 6) {
              const fx = c.bx0 + (x + 0.5) / sa, fy = c.by1 - (y + 0.5) / sa;
              const B = band[fy < baseB ? 0 : fy > xhB ? 2 : 1];
              B.h0 = Math.min(B.h0, Math.max(c.y0, fy - half)); B.h1 = Math.max(B.h1, Math.min(c.y1, fy + half));
              B.a = Math.min(B.a, (fx - half) / adv); B.b = Math.max(B.b, (fx + half) / adv);
            }
          }
        }
        c.sat[a] = S;
        c.inkD[2 * a] = ink / (sa * sa);
      }
      for (let l = 1; l < NL; l += 2) c.inkD[l] = 0.5 * (c.inkD[l - 1] + c.inkD[l + 1]);

      const body = band[1];
      if (isFinite(body.a)) {
        body.a = Math.min(0, body.a); body.b = Math.max(1, body.b);
        body.h0 = Math.min(body.h0, 0);
        body.h1 = Math.max(body.h1, Math.min(c.y1, this.xh));
      }
      // Merge uniform uppercase cap band into one tight rectangle
      if (isFinite(band[1].a) && isFinite(band[2].a) && !isFinite(band[0].a) && (band[2].b - band[2].a) > 0.72) {
        band[1].h1 = Math.max(band[1].h1, band[2].h1);
        band[1].a = Math.min(band[1].a, band[2].a);
        band[1].b = Math.max(band[1].b, band[2].b);
        band[2].a = Infinity;
      }
      c.bands = band.filter((B) => isFinite(B.a));
      if (!c.bands.length) c.bands = [{ a: 0, b: 1, h0: Math.min(0, c.y0), h1: Math.max(this.xh, c.y1) }];
      this.data.set(c.ch, c);
    }

    const refH = this.cap * 1.08;
    for (const c of cs) {
      for (let l = 0; l < NL; l++) c.covD[l] = c.empty ? 0 : Math.min(1, c.inkD[l] / (c.advD[l] * refH));
    }
  }

  wdth(c, l, A) {
    const t = c.advT, o = l * 9;
    if (A <= t[o]) return WD[0];
    for (let j = 0; j < 8; j++) {
      if (A <= t[o + j + 1]) return WD[j] + 12.5 * ((A - t[o + j]) / (t[o + j + 1] - t[o + j] || 1));
    }
    return WD[8];
  }

  feasible(c, l, A) {
    const o = l * 9;
    return A >= c.advT[o] * 0.99 && A <= c.advT[o + 8] * 1.01;
  }

  path(c, l, A) {
    const wq = Math.round(this.wdth(c, l, A) * 4) / 4;
    const key = c.gid + "|" + l + "|" + wq;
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

// ---------- Occupancy grid (2× sub-pixel precision for ultra-tight zero-overlap packing) ----------

class Occ {
  constructor(W, H) {
    this.W = W; this.H = H;
    this.s = 2;
    this.sw = W * 2; this.sh = H * 2;
    this.a = new Uint8Array(this.sw * this.sh);
    this.bw = Math.ceil(this.sw / 16); this.bh = Math.ceil(this.sh / 16);
    this.c = new Uint16Array(this.bw * this.bh);
    this.used = 0;
  }
  free(x0, y0, x1, y1) {
    if (x0 < 0 || y0 < 0 || x1 > this.W || y1 > this.H) return false;
    const X0 = Math.floor(x0 * 2), Y0 = Math.floor(y0 * 2), X1 = Math.ceil(x1 * 2), Y1 = Math.ceil(y1 * 2);
    if (X1 <= X0 || Y1 <= Y0) return true;
    const W = this.sw, bw = this.bw, c = this.c, a = this.a;
    for (let by = Y0 >> 4, by1 = (Y1 - 1) >> 4; by <= by1; by++) {
      const brow = by * bw;
      for (let bx = X0 >> 4, bx1 = (X1 - 1) >> 4; bx <= bx1; bx++) {
        if (!c[brow + bx]) continue;
        const cx0 = X0 > (bx << 4) ? X0 : bx << 4;
        const cx1 = X1 < ((bx + 1) << 4) ? X1 : (bx + 1) << 4;
        const cy0 = Y0 > (by << 4) ? Y0 : by << 4;
        const cy1 = Y1 < ((by + 1) << 4) ? Y1 : (by + 1) << 4;
        if (cx1 - cx0 === 16 && cy1 - cy0 === 16) return false;
        for (let y = cy0; y < cy1; y++) {
          const r = y * W;
          for (let x = cx0; x < cx1; x++) if (a[r + x]) return false;
        }
      }
    }
    return true;
  }
  mark(x0, y0, x1, y1, v) {
    const X0 = Math.max(0, Math.floor(x0 * 2)), Y0 = Math.max(0, Math.floor(y0 * 2));
    const X1 = Math.min(this.sw, Math.ceil(x1 * 2)), Y1 = Math.min(this.sh, Math.ceil(y1 * 2));
    const W = this.sw, bw = this.bw, c = this.c, a = this.a;
    const d = v ? 1 : -1;
    for (let y = Y0; y < Y1; y++) {
      const r = y * W, b = (y >> 4) * bw;
      for (let x = X0; x < X1; x++) {
        if (a[r + x] === v) continue;
        a[r + x] = v;
        c[b + (x >> 4)] += d;
        this.used += d;
      }
    }
  }
  at(x, y) {
    const sx = (x * 2) | 0, sy = (y * 2) | 0;
    return sx < 0 || sy < 0 || sx >= this.sw || sy >= this.sh ? 1 : this.a[sy * this.sw + sx];
  }
  fillRatio() { return this.used / Math.max(1, this.sw * this.sh); }
}

// ---------- Cloud ----------

export class Cloud {
  constructor(o) {
    Object.assign(this, o);
    const F = this.font, P = this.P;
    this.rnd = rng(o.seed);
    this.Wg = Math.ceil(this.Wt / this.g);
    this.Hg = Math.ceil(this.Ht / this.g);
    this.innerSpaceScale = 0.85; // natural, clearly readable spaces inside multi-word items
    this.spaceScale = 1.06; // slightly wider gap between distinct items so adjacent words stay distinct

    const clean = (t) => [...t.replace(/\s+/g, " ").trim()].filter((ch) => ch === " " || F.has(ch)).join("");
    this.items = this.items.map((it) => ({ ...it, text: clean(it.text) })).filter((it) => it.text).sort((a, b) => b.imp - a.imp);
    this.fillers = this.fillers.map(clean).filter(Boolean);
    this.fillers = this.fillers.concat(this.items.map((it) => it.text));
    this.fillersByLen = [...new Set(this.fillers)].sort((a, b) => a.length - b.length);
    this.recent = [];
    this.recentSet = new Set();

    const all = [...this.items.map((i) => i.text), ...this.fillers].join(" ");
    F.ensure([...new Set([...all, ...all.toUpperCase(), ...all.toLowerCase(), " "])]);
    this.space = F.data.get(" ");

    // Achievable pure-font ink range (tight cap-height packing, wdth 150 → 50, wght 100 → 900)
    let iLo = 0, iHi = 0, aLo = 0, aHi = 0;
    const refH = F.cap * 1.08;
    for (const ch of all) {
      const c = F.data.get(ch);
      if (!c || c.empty) continue;
      iLo += c.inkD[0]; aLo += c.advD[0] * refH;
      iHi += c.inkD[NL - 1]; aHi += c.advD[NL - 1] * refH;
    }
    this.lo = Math.max(0.015, iLo / Math.max(1, aLo));
    this.hi = Math.min(0.82, (iHi / Math.max(1, aHi)) * 0.96);

    let adv = 0, na = 0;
    for (const ch of this.fillers.join("")) {
      const c = F.data.get(ch);
      if (c && !c.empty) { adv += c.advD[16]; na++; }
    }
    this.avgAdv = na ? adv / na : F.upem * 0.5;

    this.pitch = this.Ht / P.lines;
    this.Emin = ((this.pitch / LEAD) * F.upem) / F.xh;
    this.occ = new Occ(Math.ceil(this.Wt), Math.ceil(this.Ht));
    this.words = [];
    this.poolRaw = [];
  }

  noteUsed(raw) {
    this.recent.push(raw);
    this.recentSet.add(raw);
    if (this.recent.length > 18) {
      const old = this.recent.shift();
      if (!this.recent.includes(old)) this.recentSet.delete(old);
    }
  }

  // Spread tone v (0..1) evenly in perceptual L* over [lo, hi]
  inkFor(v, lo, hi) {
    v = v < 0 ? 0 : v > 1 ? 1 : v;
    if (this.P.inverted) {
      const a = Lstar(lo), b = Lstar(hi);
      return Ylin(a + (b - a) * v);
    }
    const a = Lstar(1 - lo), b = Lstar(1 - hi);
    return 1 - Ylin(a + (b - a) * v);
  }

  // ----- 0. Fast Image Analysis: local contrast, midtone sculpting, detail & orientation -----
  analyzeImage() {
    const W = this.Wg, H = this.Hg, N = W * H, g = this.g;
    const q = 2, w = Math.ceil(W / q), h = Math.ceil(H / q), n = w * h;
    const src0 = new Float32Array(n), cnt = new Float32Array(n);
    for (let y = 0; y < H; y++) {
      const yy = (y / q) | 0;
      for (let x = 0; x < W; x++) {
        const idx = yy * w + ((x / q) | 0);
        src0[idx] += this.dark[y * W + x];
        cnt[idx]++;
      }
    }
    for (let i = 0; i < n; i++) src0[i] /= cnt[i];

    const pCell = this.pitch / (g * q);
    const smLow = blurG(src0, w, h, gauss1(Math.max(1.0, 3.2 * pCell)), true);
    const sharpAmt = this.P.sharp ?? 0.24;
    const inv = this.P.inverted;
    // Gentle midtone lift on pos (black-on-white) to keep 3D facial sculpting; linear on inv!
    const mg = inv ? (this.P.midGammaInv ?? 1.0) : (this.P.midGamma ?? 0.88);
    const enhanced = new Float32Array(N);

    for (let y = 0; y < H; y++) {
      const fy = Math.min(h - 1, Math.max(0, (y + 0.5) / q - 0.5));
      const y0 = fy | 0, y1 = Math.min(h - 1, y0 + 1), ty = fy - y0;
      for (let x = 0; x < W; x++) {
        const fx = Math.min(w - 1, Math.max(0, (x + 0.5) / q - 0.5));
        const x0 = fx | 0, x1 = Math.min(w - 1, x0 + 1), tx = fx - x0;
        const sm = (smLow[y0 * w + x0] * (1 - tx) + smLow[y0 * w + x1] * tx) * (1 - ty)
                 + (smLow[y1 * w + x0] * (1 - tx) + smLow[y1 * w + x1] * tx) * ty;
        const i = y * W + x;
        let v = this.dark[i] + sharpAmt * (this.dark[i] - sm);
        v = v < 0 ? 0 : v > 1 ? 1 : v;
        if (mg !== 1.0) v = inv ? 1 - Math.pow(1 - v, mg) : Math.pow(v, mg);
        enhanced[i] = v;
      }
    }
    this.enhanced = enhanced;

    // Global target T mapped across pure variable font's FULL achievable range
    const tLo = Math.max(0.010, this.lo * 0.60);
    const tHi = Math.min(0.80, this.hi * 1.04);
    this.T = new Float32Array(N);
    for (let i = 0; i < N; i++) this.T[i] = this.inkFor(enhanced[i], tLo, tHi);
    this.tau2 = (this.P.tol * (this.hi - this.lo)) ** 2;

    // Multi-scale structure tensor & detail saliency map on half-res grid
    const src = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let v = src0[i] + sharpAmt * (src0[i] - smLow[i]);
      v = v < 0 ? 0 : v > 1 ? 1 : v;
      if (mg !== 1.0) v = inv ? 1 - Math.pow(1 - v, mg) : Math.pow(v, mg);
      src[i] = v;
    }

    const s1 = blurG(src, w, h, gauss1(Math.max(0.5, 0.55 * pCell)), true);
    const s2 = blurG(src, w, h, gauss1(Math.max(1.0, 2.4 * pCell)), true);

    const gx2 = new Float32Array(n), gy2 = new Float32Array(n), hf = new Float32Array(n);
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        const gx = (s1[i - w + 1] + 2 * s1[i + 1] + s1[i + w + 1] - s1[i - w - 1] - 2 * s1[i - 1] - s1[i + w - 1]) * 0.25;
        const gy = (s1[i + w - 1] + 2 * s1[i + w] + s1[i + w + 1] - s1[i - w - 1] - 2 * s1[i - w] - s1[i - w + 1]) * 0.25;
        gx2[i] = gx * gx;
        gy2[i] = gy * gy;
        hf[i] = Math.abs(s1[i] - s2[i]);
      }
    }
    const kt = gauss1(Math.max(1.2, 2.6 * pCell));
    const Jxx = blurG(gx2, w, h, kt, true);
    const Jyy = blurG(gy2, w, h, kt, true);
    const hfs = blurG(hf, w, h, kt, true);

    const detLow = new Float32Array(n);
    const anisoLow = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      detLow[i] = Math.sqrt(Jxx[i] + Jyy[i]) * 0.75 + hfs[i] * 1.4;
      anisoLow[i] = (Jyy[i] - Jxx[i]) / (Jxx[i] + Jyy[i] + 0.0015);
    }
    const sorted = Float32Array.from(detLow).sort();
    const p95 = Math.max(1e-4, sorted[Math.floor(0.95 * (n - 1))]);
    for (let i = 0; i < n; i++) detLow[i] = Math.min(2.0, detLow[i] / p95);

    this.rankW = w; this.rankH = h;
    this.rank = detLow; this.impW = detLow;

    const imp = (this.imp = new Float32Array(N));
    const aniso = (this.aniso = new Float32Array(N));
    for (let y = 0; y < H; y++) {
      const fy = Math.min(h - 1, Math.max(0, (y + 0.5) / q - 0.5));
      const y0 = fy | 0, y1 = Math.min(h - 1, y0 + 1), ty = fy - y0;
      for (let x = 0; x < W; x++) {
        const fx = Math.min(w - 1, Math.max(0, (x + 0.5) / q - 0.5));
        const x0 = fx | 0, x1 = Math.min(w - 1, x0 + 1), tx = fx - x0;
        const i00 = y0 * w + x0, i01 = y0 * w + x1, i10 = y1 * w + x0, i11 = y1 * w + x1;
        const i = y * W + x;
        imp[i] = (detLow[i00] * (1 - tx) + detLow[i01] * tx) * (1 - ty) + (detLow[i10] * (1 - tx) + detLow[i11] * tx) * ty;
        aniso[i] = (anisoLow[i00] * (1 - tx) + anisoLow[i01] * tx) * (1 - ty) + (anisoLow[i10] * (1 - tx) + anisoLow[i11] * tx) * ty;
      }
    }

    const T2 = new Float32Array(N);
    for (let i = 0; i < N; i++) T2[i] = this.T[i] * this.T[i];
    this.ST1 = satOf(this.T, W, H);
    this.ST2 = satOf(T2, W, H);
    this.SDet = satOf(imp, W, H);
    this.SAniso = satOf(aniso, W, H);

    this.buildDirField();
  }

  // Clean axis-aligned rectangular orientation blocks:
  // Vertical domains sit on a coarse rectangular grid so their edges are straight (zero diagonal
  // staircase seams!), and high-detail horizontal facial features (eyes, eyebrows, lips, teeth)
  // are protected so no vertical/horizontal seam ever slices across them!
  buildDirField() {
    const W = this.Wg, H = this.Hg, rot = this.P.rot;
    const dir = (this.dirField = new Uint8Array(W * H));
    if (rot <= 0.01) return;
    if (rot >= 0.99) { dir.fill(1); return; }

    // Coarse rectangular blocks (~10 pitches wide × 10 pitches tall)
    const block = Math.max(12, Math.round((10 * this.pitch) / this.g));
    const bxN = Math.ceil(W / block), byN = Math.ceil(H / block);
    const noise = perlin2((this.seed ^ 0x51a3b7) | 0);
    const blocks = [];

    for (let by = 0; by < byN; by++) {
      const y0 = by * block, y1 = Math.min(H, y0 + block);
      for (let bx = 0; bx < bxN; bx++) {
        const x0 = bx * block, x1 = Math.min(W, x0 + block);
        let detS = 0, anS = 0, cnt = 0;
        for (let y = y0; y < y1; y += 2) {
          const row = y * W;
          for (let x = x0; x < x1; x += 2) {
            detS += this.imp[row + x];
            anS += this.aniso[row + x];
            cnt++;
          }
        }
        const det = cnt ? detS / cnt : 0;
        const an = cnt ? anS / cnt : 0;
        // Protect ALL high-detail facial features (eyes, nose, cheeks, lips, teeth) so no vertical
        // column band ever cuts a distracting seam across the subject's face!
        const protectedHoriz = det > 0.36 || (det > 0.26 && an > -0.15);
        const nVal = 0.5 + 0.5 * noise(bx * 0.42 + 4.7, by * 0.42 - 2.9);
        const vertScore = nVal - 0.30 * an - 0.50 * det;
        blocks.push({ x0, y0, x1, y1, protectedHoriz, vertScore });
      }
    }

    // Select top eligible blocks up to rot fraction (keeping central detailed features seamless)
    const eligible = blocks.filter((b) => !b.protectedHoriz);
    eligible.sort((a, b) => b.vertScore - a.vertScore);
    const want = Math.min(eligible.length, Math.round(blocks.length * rot * 0.72));
    for (let i = 0; i < want; i++) {
      const b = eligible[i];
      for (let y = b.y0; y < b.y1; y++) {
        const row = y * W;
        for (let x = b.x0; x < b.x1; x++) dir[row + x] = 1;
      }
    }
  }

  sampleT(x, y) {
    const g = this.g, w = this.Wg, h = this.Hg;
    const fx = Math.min(w - 1, Math.max(0, x / g - 0.5)), fy = Math.min(h - 1, Math.max(0, y / g - 0.5));
    const x0 = fx | 0, y0 = fy | 0, x1 = Math.min(w - 1, x0 + 1), y1 = Math.min(h - 1, y0 + 1);
    const tx = fx - x0, ty = fy - y0, T = this.T;
    const a = T[y0 * w + x0] + (T[y0 * w + x1] - T[y0 * w + x0]) * tx;
    const b = T[y1 * w + x0] + (T[y1 * w + x1] - T[y1 * w + x0]) * tx;
    return a + (b - a) * ty;
  }

  satBox(S, x0, y0, x1, y1) {
    const g = this.g, W = this.Wg, H = this.Hg;
    const gx0 = Math.max(0, Math.min(W, x0 / g)), gy0 = Math.max(0, Math.min(H, y0 / g));
    const gx1 = Math.max(0, Math.min(W, x1 / g)), gy1 = Math.max(0, Math.min(H, y1 / g));
    const area = Math.max(1e-9, (gx1 - gx0) * (gy1 - gy0));
    return (satAt(S, W, H, gx1, gy1) - satAt(S, W, H, gx0, gy1) - satAt(S, W, H, gx1, gy0) + satAt(S, W, H, gx0, gy0)) / area;
  }

  // ----- Word geometry & occupancy -----
  word(text, E, o, stretch = 1) {
    const F = this.font, letters = [];
    for (const ch of text) {
      const c = F.data.get(ch);
      if (!c) continue;
      const baseA = c.empty ? c.advD[16] * this.innerSpaceScale : c.advD[16];
      letters.push({ c, l: 16, A: baseA * stretch, s: 0 });
    }
    const w = { text, E, k: E / F.upem, o, letters, stretch, X0: 0, Y0: 0, len: 0 };
    this.relayout(w);
    return w;
  }

  relayout(w) {
    let s = 0;
    const k = w.k;
    for (const L of w.letters) { L.s = s; s += L.A * k; }
    w.len = s;
    let s0 = Infinity, s1 = -Infinity, h0 = Infinity, h1 = -Infinity;
    for (const L of w.letters) {
      for (const b of L.c.bands) {
        s0 = Math.min(s0, L.s + b.a * L.A * k);
        s1 = Math.max(s1, L.s + b.b * L.A * k);
        h0 = Math.min(h0, b.h0 * k);
        h1 = Math.max(h1, b.h1 * k);
      }
    }
    if (!isFinite(s0)) { s0 = 0; s1 = w.len; h0 = 0; h1 = this.font.xh * k; }
    w.s0 = s0; w.s1 = s1; w.h0 = h0; w.h1 = h1;
  }

  box(w) { return w.o === 0 ? [w.s1 - w.s0, w.h1 - w.h0] : [w.h1 - w.h0, w.s1 - w.s0]; }

  anchor(w, bx, by) {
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

  rects(w, pad, fn, endPad = 0) {
    const k = w.k, o = w.o, X0 = w.X0, Y0 = w.Y0;
    const nL = w.letters.length, W = this.Wt, H = this.Ht;
    for (let li = 0; li < nL; li++) {
      const L = w.letters[li];
      const bands = L.c.bands, Ls = L.s, LAk = L.A * k;
      const e0 = li === 0 ? endPad : 0;
      const e1 = li === nL - 1 ? endPad : 0;
      for (let bi = 0; bi < bands.length; bi++) {
        const b = bands[bi];
        const s0 = Ls + b.a * LAk - pad, s1 = Ls + b.b * LAk + pad;
        const h0 = b.h0 * k - pad, h1 = b.h1 * k + pad;
        let x0, y0, x1, y1;
        if (o === 0) {
          x0 = X0 + s0; y0 = Y0 - h1; x1 = X0 + s1; y1 = Y0 - h0;
          if (e0) x0 = Math.max(0, x0 - e0);
          if (e1) x1 = Math.min(W, x1 + e1);
        } else if (o === 1) {
          x0 = X0 + h0; y0 = Y0 + s0; x1 = X0 + h1; y1 = Y0 + s1;
          if (e0) y0 = Math.max(0, y0 - e0);
          if (e1) y1 = Math.min(H, y1 + e1);
        } else {
          x0 = X0 - h1; y0 = Y0 - s1; x1 = X0 - h0; y1 = Y0 - s0;
          if (e0) y1 = Math.min(H, y1 + e0);
          if (e1) y0 = Math.max(0, y0 - e1);
        }
        if (fn(x0, y0, x1, y1) === false) return false;
      }
    }
    return true;
  }

  pad(w) { return this.P.spacing * w.E + 0.14; }
  // Enforce a subtle breathing margin at the start/end of every item so distinct words placed
  // end-to-end stay unmistakably distinct!
  fits(w) {
    const p = this.pad(w);
    const ep = Math.max(0, 0.09 * w.E - p);
    return this.rects(w, p, (a, b, c, d) => this.occ.free(a, b, c, d), ep);
  }
  place(w, kind) { w.kind = kind; this.remark(w); this.words.push(w); }
  unmark(w) { this.rects(w, 0, (a, b, c, d) => this.occ.mark(a, b, c, d, 0)); this.cells(w, -1); }
  remark(w) { this.rects(w, 0, (a, b, c, d) => this.occ.mark(a, b, c, d, 1)); this.cells(w, 1); }

  cells(w, d) {
    const g = this.g, W = this.Wg, H = this.Hg;
    const C = (this.cellN = this.cellN || new Int32Array(W * H));
    this.rects(w, 0, (x0, y0, x1, y1) => {
      const X0 = Math.max(0, Math.floor(x0 / g)), Y0 = Math.max(0, Math.floor(y0 / g));
      const X1 = Math.min(W, Math.ceil(x1 / g)), Y1 = Math.min(H, Math.ceil(y1 / g));
      for (let y = Y0; y < Y1; y++) {
        const r = y * W;
        for (let x = X0; x < X1; x++) C[r + x] += d;
      }
    });
    this.cellsDirty = true;
  }

  occSat() {
    if (this.OS && !this.cellsDirty) return this.OS;
    const W = this.Wg, H = this.Hg, W1 = W + 1;
    const C = (this.cellN = this.cellN || new Int32Array(W * H));
    const S = (this.OS = this.OS || new Int32Array(W1 * (H + 1)));
    for (let y = 0; y < H; y++) {
      let row = 0;
      const r = y * W, s0 = y * W1, s1 = s0 + W1;
      for (let x = 0; x < W; x++) {
        row += C[r + x] > 0 ? 1 : 0;
        S[s1 + x + 1] = S[s0 + x + 1] + row;
      }
    }
    this.cellsDirty = false;
    return S;
  }

  bestLevel(c, t) {
    let best = 16, e = Infinity;
    for (let l = 0; l < NL; l++) {
      const d = Math.abs(c.covD[l] - t);
      if (d < e) { e = d; best = l; }
    }
    return best;
  }

  // Tone-adaptive letter advances: high-ink letters condense (wdth → 50), low-ink letters widen (wdth → 122).
  // Spaces inside multi-word items scale naturally with their neighbouring letters' local weight/width
  // so multi-word phrases stay effortlessly readable at both condensed bold and wide light weights!
  estimate(w, keepStart = true) {
    const hc = this.font.xh * 0.5 * w.k;
    const start = keepStart ? this.toPage(w, 0, 0) : null;
    for (let it = 0; it < 2; it++) {
      let lastL = 16;
      for (let i = 0; i < w.letters.length; i++) {
        const L = w.letters[i];
        if (L.c.empty) continue;
        const [x, y] = this.toPage(w, L.s + (L.A * w.k) / 2, hc);
        const t = this.sampleT(x, y);
        L.l = this.bestLevel(L.c, t);
        L.A = L.c.advD[L.l] * w.stretch;
        lastL = L.l;
      }
      for (let i = 0; i < w.letters.length; i++) {
        const L = w.letters[i];
        if (!L.c.empty) continue;
        const prev = i > 0 && !w.letters[i - 1].c.empty ? w.letters[i - 1].l : lastL;
        const next = i + 1 < w.letters.length && !w.letters[i + 1].c.empty ? w.letters[i + 1].l : prev;
        L.l = (prev + next) >> 1;
        L.A = Math.max(L.c.advD[16] * 0.72, L.c.advD[L.l]) * this.innerSpaceScale * w.stretch;
      }
      this.relayout(w);
    }
    if (keepStart) {
      const [x, y] = this.toPage(w, 0, 0);
      w.X0 += start[0] - x; w.Y0 += start[1] - y;
    }
  }

  setStretch(w, f) {
    w.stretch = f;
    for (const L of w.letters) {
      L.A = (L.c.empty
        ? Math.max(L.c.advD[16] * 0.72, L.c.advD[L.l]) * this.innerSpaceScale
        : L.c.advD[L.l]) * f;
    }
    this.relayout(w);
  }

  // ----- Filler pool -----
  rawFiller(i) {
    while (this.poolRaw.length <= i) {
      const order = this.fillers.slice();
      for (let j = order.length - 1; j > 0; j--) {
        const m = (this.rnd() * (j + 1)) | 0;
        [order[j], order[m]] = [order[m], order[j]];
      }
      for (const t of order) this.poolRaw.push(t);
    }
    return this.poolRaw[i];
  }

  takeRaw(i) {
    const raw = this.poolRaw.splice(i, 1)[0];
    if (raw) this.noteUsed(raw);
  }

  // Smart case: in mixed mode, UPPERCASE in medium/high-ink zones (solid cap silhouette, ~1.35× denser,
  // zero descender air gaps!), lowercase in very low-ink zones for lightest hairlines & organic variety.
  caseForTone(t, tone) {
    const m = this.P.caseMode;
    if (m !== "mixed") return variant(t, m);
    if (tone > 0.20) return t.toUpperCase();
    if (tone < 0.13) return t.toLowerCase();
    const r = this.rnd();
    return variant(t, r < 0.50 ? "upper" : r < 0.80 ? "typed" : "lower");
  }

  // Exact 2D pixel-level shape cost of a candidate word against T(x, y)
  exactShapeCost(w) {
    const g = this.g, W = this.Wg, H = this.Hg, T = this.T;
    const sa = ATLAS_EM / this.font.upem;
    const [bx0, by0] = this.bbox(w);
    this.estimate(w, false);
    this.anchor(w, bx0, by0);
    const [x0, y0, x1, y1] = this.bbox(w);
    if (x0 < 0 || y0 < 0 || x1 > this.Wt || y1 > this.Ht) return Infinity;

    const stride = Math.max(1, Math.round(w.E / 42));
    const gx0 = Math.max(0, Math.floor(x0 / g)), gy0 = Math.max(0, Math.floor(y0 / g));
    const gx1 = Math.min(W, Math.ceil(x1 / g)), gy1 = Math.min(H, Math.ceil(y1 / g));
    const bw = Math.ceil((gx1 - gx0) / stride), bh = Math.ceil((gy1 - gy0) / stride);
    if (bw <= 0 || bh <= 0) return Infinity;

    const R = new Float32Array(bw * bh);
    const cov = new Uint8Array(bw * bh);

    for (const L of w.letters) {
      if (L.c.empty) continue;
      const ll = this.letterRegion(w, L, g * stride, sa);
      if (!ll) continue;
      const buf = new Float32Array(ll.gw * ll.gh);
      let bestL = L.l, bestE = Infinity;
      const testL = (l) => {
        if (l < 0 || l >= NL || !ll.feasMask[l]) return;
        this.maskInto(ll, l, buf);
        let e = 0;
        for (let j = 0; j < ll.gh; j++) {
          const ty = Math.min(H - 1, (ll.gy0 + j) * stride);
          const rowT = ty * W, rowM = j * ll.gw;
          for (let i = 0; i < ll.gw; i++) {
            const tx = Math.min(W - 1, (ll.gx0 + i) * stride);
            const d = buf[rowM + i] - T[rowT + tx];
            e += d * d;
          }
        }
        if (e < bestE) { bestE = e; bestL = l; }
      };
      for (let l = 0; l < NL; l += 8) testL(l);
      const center = bestL;
      testL(center - 4); testL(center + 4);
      L.l = bestL;
      this.maskInto(ll, bestL, buf);
      const ogx = Math.floor(gx0 / stride), ogy = Math.floor(gy0 / stride);
      for (let j = 0; j < ll.gh; j++) {
        const y = ll.gy0 + j - ogy;
        if (y < 0 || y >= bh) continue;
        for (let i = 0; i < ll.gw; i++) {
          const x = ll.gx0 + i - ogx;
          if (x < 0 || x >= bw) continue;
          const v = buf[j * ll.gw + i];
          R[y * bw + x] = Math.min(1, R[y * bw + x] + v);
          if (v > 0.01) cov[y * bw + x] = 1;
        }
      }
    }

    // Tiny 3×3 perceptual blur on R so 2D shape scoring judges true perceived tone shape
    // rather than penalizing high-ink letters for their internal binary stroke/counter contrast!
    const Rb = new Float32Array(bw * bh);
    for (let j = 0; j < bh; j++) {
      const r0 = (j > 0 ? j - 1 : 0) * bw, r1 = j * bw, r2 = (j + 1 < bh ? j + 1 : bh - 1) * bw;
      for (let i = 0; i < bw; i++) {
        const im = i > 0 ? i - 1 : 0, ip = i + 1 < bw ? i + 1 : bw - 1;
        const v = (R[r0 + im] + 2 * R[r0 + i] + R[r0 + ip]
          + 2 * R[r1 + im] + 4 * R[r1 + i] + 2 * R[r1 + ip]
          + R[r2 + im] + 2 * R[r2 + i] + R[r2 + ip]) * (1 / 16);
        Rb[r1 + i] = v;
      }
    }

    let err = 0, wSum = 0;
    for (let j = 0; j < bh; j++) {
      const ty = Math.min(H - 1, gy0 + j * stride);
      const rowT = ty * W, rowR = j * bw;
      for (let i = 0; i < bw; i++) {
        const tx = Math.min(W - 1, gx0 + i * stride);
        const d = Rb[rowR + i] - T[rowT + tx];
        const wt = cov[rowR + i] ? 1.0 : 0.45;
        err += wt * d * d;
        wSum += wt;
      }
    }
    return wSum > 0 ? err / wSum : Infinity;
  }

  // ----- 1. Featured items: importance-sized, shape-matched, spatially balanced -----
  sizeFor(imp) {
    const P = this.P;
    return this.Emin * (1 + (P.topRatio - 1) * Math.pow(Math.max(0, imp) / this.maxImp, P.gamma));
  }

  async placeFeatured() {
    const P = this.P, m = P.freedom;
    const items = this.items.filter((it) => it.imp > 0).map((it) => ({ ...it, scale: 1, tries: 0 }));
    if (!items.length) return;
    this.maxImp = items[0].imp;
    const W = this.Wg, H = this.Hg, W1 = W + 1, g = this.g;
    const SDet = this.SDet, SAniso = this.SAniso, ST1 = this.ST1, ST2 = this.ST2;
    const placedCenters = [];
    let t0 = performance.now();

    for (let ii = 0; ii < items.length; ii++) {
      const it = items[ii];
      if (performance.now() - t0 > 40) {
        this.onProgress?.("placing", ii / items.length);
        await yieldNow(); t0 = performance.now();
        if (this.shouldStop?.()) return;
      }
      const targetE = this.sizeFor(it.imp);
      const E = it.scale * targetE;
      const variants = P.caseMode === "mixed"
        ? [...new Set(["upper", "typed", "lower"].map((cm) => variant(it.text, cm)))]
        : [variant(it.text, P.caseMode)];
      const scales = m > 0.01 ? [...new Set([1 - m, 1, 1 + m])] : [1];
      const rots = P.rot <= 0.02 ? [0] : P.rot >= 0.98 ? [1, -1] : [0, 1, -1];
      const OS = this.occSat();
      const cands = [];

      for (let vi = 0; vi < variants.length; vi++) {
        const v = variants[vi];
        for (const o of rots) {
          for (const f of scales) {
            const Ef = E * f;
            const w = this.word(v, Ef, o);
            const [bw, bh] = this.box(w);
            if (bw > this.Wt || bh > this.Ht) continue;
            const gw = Math.ceil(bw / g), gh = Math.ceil(bh / g);
            const invArea = 1 / Math.max(1, gw * gh);
            const step = Math.max(4, Math.round((0.35 * Ef) / g));
            const ox = (this.rnd() * step) | 0, oy = (this.rnd() * step) | 0;
            const sizeRatio = E / this.Emin;
            const nudgePen = 0.08 * Math.log(f) ** 2;
            const rotPen = o ? 0.015 * (1 - P.rot) : 0;
            const detScale = 0.08 * Math.pow(Math.max(1, sizeRatio - 0.5), 1.45);
            const repRad = Math.max(240, 3.8 * Ef);
            const repRad2 = repRad * repRad, invRep = 1 / repRad;
            const nPlaced = placedCenters.length;

            const top = [];
            for (let Y = oy; Y + gh <= H; Y += step) {
              const r0 = Y * W1, r1 = (Y + gh) * W1;
              const cy = Y * g + bh * 0.5;
              for (let X = ox; X + gw <= W; X += step) {
                const i00 = r0 + X, i01 = i00 + gw, i10 = r1 + X, i11 = i10 + gw;
                if (OS[i11] - OS[i01] - OS[i10] + OS[i00] > 0) continue;
                const det = (SDet[i11] - SDet[i01] - SDet[i10] + SDet[i00]) * invArea;
                const an = (SAniso[i11] - SAniso[i01] - SAniso[i10] + SAniso[i00]) * invArea;
                const mT = (ST1[i11] - ST1[i01] - ST1[i10] + ST1[i00]) * invArea;
                const mT2 = (ST2[i11] - ST2[i01] - ST2[i10] + ST2[i00]) * invArea;
                const varT = mT2 - mT * mT;
                const cx = X * g + bw * 0.5;
                // Spread featured words across different smooth regions instead of piling into one corner!
                let crowdPen = 0;
                for (let pi = 0; pi < nPlaced; pi++) {
                  const dx = cx - placedCenters[pi][0], dy = cy - placedCenters[pi][1];
                  const d2 = dx * dx + dy * dy;
                  if (d2 < repRad2) {
                    const u = 1 - Math.sqrt(d2) * invRep;
                    crowdPen += 0.045 * u * u;
                  }
                }
                const detPen = detScale * det;
                const alignPen = 0.012 * (o === 0 ? -an : an);
                const score = (varT > 0 ? varT : 0) * 0.75 + detPen + crowdPen + alignPen + nudgePen + rotPen + 0.005 * this.rnd();
                if (top.length < 4 || score < top[top.length - 1].score) {
                  top.push({ v, o, f, Ef, x0: X * g, y0: Y * g, detPen, crowdPen, nudgePen, rotPen, alignPen, score });
                  top.sort((a, b) => a.score - b.score);
                  if (top.length > 4) top.pop();
                }
              }
            }
            for (const t of top) cands.push(t);
          }
        }
      }

      cands.sort((a, b) => a.score - b.score);
      let best = null, tested = 0;
      for (let i = 0; i < cands.length && tested < 10; i++) {
        const c = cands[i];
        const w = this.word(c.v, c.Ef, c.o);
        this.anchor(w, c.x0, c.y0);
        const shapeErr = this.exactShapeCost(w);
        if (!isFinite(shapeErr) || !this.fits(w)) continue;
        tested++;
        const total = shapeErr + c.detPen + c.crowdPen + c.nudgePen + c.rotPen + c.alignPen;
        if (!best || total < best.total) best = { w, total };
      }

      if (best) {
        best.w.target = targetE;
        this.place(best.w, "top");
        const b = this.bbox(best.w);
        placedCenters.push([(b[0] + b[2]) * 0.5, (b[1] + b[3]) * 0.5]);
      } else if (E * 0.82 > this.Emin && ++it.tries < 4) {
        it.scale *= 0.82;
        items.splice(ii + 1, 0, it);
      }
    }
  }

  // ----- 2. Detail-Adaptive Multi-Scale Cloud: bold larger words across ALL calm/smooth zones,
  // concentrating fine small text strictly where image detail demands high resolution! -----
  async adaptiveCloud() {
    const P = this.P;
    if (P.spread <= 1.15) return;
    const scales = [];
    let E = this.Emin * P.spread;
    while (E > this.Emin * 1.28) { scales.push(E); E *= 0.82; }
    if (!scales.length) return;

    const totalArea = this.occ.W * this.occ.H;
    const maxCloudArea = 0.65 * totalArea; // let smooth areas fill boldly with large/medium text!
    let totalFilled = 0;
    this.greedyStats = [];
    const W = this.Wg, H = this.Hg, W1 = W + 1, g = this.g;
    const SDet = this.SDet, SAniso = this.SAniso, ST1 = this.ST1, ST2 = this.ST2;

    for (let si = 0; si < scales.length; si++) {
      if (totalFilled >= maxCloudArea) break;
      const Es = scales[si];
      const sizeRatio = Es / this.Emin;
      // Polarity-invariant detail & tone-variance gating:
      // Smooth regions (light OR dark — cheeks, forehead, beard, chin, background) get bold large/medium text;
      // sharp facial focal features (eyes, pupils, nostrils, lips, teeth, wrinkles) stay reserved for fine Emin text!
      const detCap = Math.min(0.56, (0.62 / Math.pow(sizeRatio, 0.78)) * (0.45 + 14 * P.tol));
      const varCap = Math.min(0.06, (0.045 / Math.pow(sizeRatio, 0.85)) * (0.5 + 14 * P.tol));
      const scaleShare = ((maxCloudArea - totalFilled) / Math.max(1, scales.length - si)) * 1.4;
      let filled = 0, misses = 0, placed = 0, t0 = performance.now();

      while (filled < scaleShare && totalFilled < maxCloudArea && misses < 16) {
        if (performance.now() - t0 > 40) {
          this.onProgress?.("placing", (si + Math.min(1, filled / Math.max(1, scaleShare))) / scales.length);
          await yieldNow(); t0 = performance.now();
          if (this.shouldStop?.()) return;
        }
        const raw = this.rawFiller(misses);
        const Ef = Es * (0.93 + 0.14 * this.rnd());
        const OS = this.occSat();
        const step = Math.max(3, Math.round((0.36 * Ef) / g));
        const ox = (this.rnd() * step) | 0, oy = (this.rnd() * step) | 0;
        const rots = P.rot <= 0.02 ? [0] : P.rot >= 0.98 ? [1, -1] : [0, this.rnd() < 0.5 ? 1 : -1];
        const top = [];

        for (const o of rots) {
          const probeText = P.caseMode === "lower" ? raw.toLowerCase() : P.caseMode === "typed" ? raw : raw.toUpperCase();
          const pw = this.word(probeText, Ef, o);
          const [bw, bh] = this.box(pw);
          if (bw > this.Wt || bh > this.Ht) continue;
          const gw = Math.ceil(bw / g), gh = Math.ceil(bh / g);
          const invArea = 1 / Math.max(1, gw * gh);
          const padRing = 3;
          for (let Y = oy; Y + gh <= H; Y += step) {
            const r0 = Y * W1, r1 = (Y + gh) * W1;
            const ry0 = (Y > padRing ? Y - padRing : 0) * W1;
            const ry1 = (Y + gh + padRing < H ? Y + gh + padRing : H) * W1;
            const nearEdgeY = Y <= padRing || Y + gh >= H - padRing;
            for (let X = ox; X + gw <= W; X += step) {
              const i00 = r0 + X, i01 = i00 + gw, i10 = r1 + X, i11 = i10 + gw;
              if (OS[i11] - OS[i01] - OS[i10] + OS[i00] > 0) continue;
              const det = (SDet[i11] - SDet[i01] - SDet[i10] + SDet[i00]) * invArea;
              if (det > detCap) continue;
              const mT = (ST1[i11] - ST1[i01] - ST1[i10] + ST1[i00]) * invArea;
              const mT2 = (ST2[i11] - ST2[i01] - ST2[i10] + ST2[i00]) * invArea;
              const varT = Math.max(0, mT2 - mT * mT);
              if (varT > varCap) continue;
              const an = (SAniso[i11] - SAniso[i01] - SAniso[i10] + SAniso[i00]) * invArea;
              const alignPen = 0.015 * (o === 0 ? -an : an);
              const rotPen = o ? 0.01 * (1 - P.rot) : 0;
              // Adjacency bonus: pack large/medium words snug against existing words or borders
              const rx0 = X > padRing ? X - padRing : 0;
              const rx1 = X + gw + padRing < W ? X + gw + padRing : W;
              const touches = nearEdgeY || X <= padRing || X + gw >= W - padRing
                || (OS[ry1 + rx1] - OS[ry0 + rx1] - OS[ry1 + rx0] + OS[ry0 + rx0] > 0);
              const adjBonus = touches ? -0.025 : 0;
              const score = varT * 0.85 + 0.14 * det + alignPen + rotPen + adjBonus + 0.008 * this.rnd();
              if (top.length < 4 || score < top[top.length - 1].score) {
                top.push({ o, x0: X * g, y0: Y * g, mT, score });
                top.sort((a, b) => a.score - b.score);
                if (top.length > 4) top.pop();
              }
            }
          }
        }

        let best = null;
        for (let ci = 0; ci < top.length; ci++) {
          const c = top[ci];
          const text = this.caseForTone(raw, c.mT);
          const w = this.word(text, Ef, c.o);
          this.anchor(w, c.x0, c.y0);
          const err = this.exactShapeCost(w);
          if (!isFinite(err) || !this.fits(w)) continue;
          const total = err + c.score * 0.35;
          if (!best || total < best.total) best = { w, total };
        }
        if (!best) { misses++; continue; }
        this.slideWord(best.w, 1.5 * Ef);
        best.w.target = Es;
        this.place(best.w, "fill");
        this.takeRaw(misses);
        const [bw, bh] = this.box(best.w);
        const area = bw * bh;
        filled += area;
        totalFilled += area;
        placed++;
        misses = 0;
      }
      this.greedyStats.push({ E: Math.round(Es), placed, share: +(filled / Math.max(1, totalArea)).toFixed(3) });
    }
  }

  slideWord(w, maxDist) {
    const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
    const first = (this.rnd() * 4) | 0;
    const across = first < 2 ? 2 + ((this.rnd() * 2) | 0) : (this.rnd() * 2) | 0;
    for (const di of [first, across]) {
      const [dx, dy] = dirs[di];
      let moved = 0;
      for (let step = maxDist * 0.5; step >= 0.5; step *= 0.5) {
        while (moved + step <= maxDist) {
          w.X0 += dx * step; w.Y0 += dy * step;
          if (this.fits(w)) moved += step;
          else { w.X0 -= dx * step; w.Y0 -= dy * step; break; }
        }
      }
    }
  }

  // ----- 3. Detail-Adaptive Variable-Pitch Strip Filling (non-monotonous + zero-trench!) -----
  // High-detail rows (eyes, pupils, lips, teeth) stay at crisp Emin; calmer rows breathe organically
  // up to ~1.6× Emin so text size smoothly tracks image detail instead of looking like uniform rows!
  async fillStrips(Ebase, vertical, stage, useDirField, phaseShift = 0) {
    const F = this.font;
    const along = vertical ? this.Ht : this.Wt;
    const across = vertical ? this.Wt : this.Ht;
    const g = this.g, Wg = this.Wg, Hg = this.Hg;
    const wantDir = vertical ? 1 : 0;
    const maxScale = Math.min(1.65, Math.max(1.0, 1 + 0.22 * (this.P.spread - 1)));

    let a = 1 + phaseShift * (F.cap * 1.08 * (Ebase / F.upem));
    let li = 0;
    while (a + F.cap * (Ebase / F.upem) <= across - 1) {
      li++;
      const o = vertical ? (this.rnd() < 0.5 ? 1 : -1) : 0;

      // Sample detail along this strip's FREE cells to pick an adaptive row size E!
      // If any free part of this strip crosses sharp facial features (high imp), keep E near Emin;
      // if this strip only fills calm/smooth areas, let E scale up organically (1.15×..1.65×)!
      let detP90 = 0;
      if (maxScale > 1.05) {
        const samples = [];
        const midA = Math.min(across - 1, a + 0.5 * F.cap * (Ebase / F.upem));
        for (let ss = 4; ss < along - 4; ss += 24) {
          const px = vertical ? midA : ss, py = vertical ? (o === 1 ? ss : along - ss) : midA;
          if (this.occ.at(px, py)) continue;
          const gx = Math.min(Wg - 1, Math.max(0, (px / g) | 0));
          const gy = Math.min(Hg - 1, Math.max(0, (py / g) | 0));
          if (useDirField && this.dirField[gy * Wg + gx] !== wantDir) continue;
          samples.push(this.imp[gy * Wg + gx]);
        }
        if (samples.length) {
          samples.sort((x, y) => x - y);
          detP90 = samples[Math.floor(0.85 * (samples.length - 1))];
        }
      }
      // Smoothly map local detail → strip scale: det >= 0.45 → 1.0× Emin; calm det ~ 0.08 → up to maxScale!
      const calm = Math.max(0, Math.min(1, (0.48 - detP90) / 0.38));
      const rowScale = 1 + calm * (maxScale - 1) * (0.55 + 0.45 * this.rnd());
      const E = Math.min(Ebase * rowScale, (across - 1 - a) / (F.cap / F.upem));
      if (E < Ebase * 0.85) break;

      const k = E / F.upem;
      const sp = this.space.advD[16] * this.spaceScale * k;
      const padE = this.P.spacing * E + 0.14;
      const basePitch = Math.ceil((F.cap * 1.03 * k + 2 * padE) * 2) / 2 + 0.1;
      const stepAlong = Math.max(2, basePitch * 0.25);

      const setStart = (w, s) => {
        if (o === 0) { w.X0 = s; w.Y0 = a + F.cap * k; }
        else if (o === 1) { w.X0 = a - w.h0; w.Y0 = s; }
        else { w.X0 = a + w.h1; w.Y0 = along - s; }
      };
      const inDomain = (s0) => {
        if (!useDirField) return true;
        const px = o === 0 ? s0 : a + 0.5 * basePitch;
        const py = o === 0 ? a + 0.5 * basePitch : o === 1 ? s0 : along - s0;
        const gx = Math.min(Wg - 1, Math.max(0, (px / g) | 0));
        const gy = Math.min(Hg - 1, Math.max(0, (py / g) | 0));
        return this.dirField[gy * Wg + gx] === wantDir;
      };
      const probeFree = (s0) => {
        if (!inDomain(s0)) return false;
        const p = padE, len = 0.28 * E;
        const b0 = a + (F.cap - F.xh) * k, b1 = a + F.cap * k;
        if (o === 0) return this.occ.free(s0 - p, b0 - p, s0 + len + p, b1 + p);
        const x0 = o === 1 ? a : a + (F.cap - F.xh) * k;
        const y0 = o === 1 ? s0 : along - s0 - len;
        return this.occ.free(x0 - p, y0 - p, x0 + F.xh * k + p, y0 + len + p);
      };

      let s = 1;
      let rowMaxH = basePitch;
      while (s < along - E * 0.5) {
        if (!probeFree(s)) { s += stepAlong; continue; }
        const runStart = s;
        while (s < along - 1 && probeFree(s)) s += stepAlong;
        const runEnd = Math.min(along - 1, s + stepAlong * 0.4);
        if (runEnd - runStart < E * 0.75) continue;

        let cur = runStart;
        let segStart = runStart;
        let seg = [];
        const flushSeg = (segEnd) => {
          if (seg.length && segEnd - (cur - sp) > E * 0.16) {
            this.justifySeg(seg, segStart, segEnd, sp, setStart);
          }
          seg = [];
        };

        while (cur < runEnd - E * 0.55) {
          const rem = runEnd - cur;
          const px = o === 0 ? cur + Math.min(rem * 0.5, 2 * E) : a + 0.5 * basePitch;
          const py = o === 0 ? a + 0.5 * basePitch : o === 1 ? cur + Math.min(rem * 0.5, 2 * E) : along - cur - Math.min(rem * 0.5, 2 * E);
          const localTone = this.sampleT(px, py);

          const searchN = rem < 8 * E ? 20 : 8;
          let best = null;
          const tryCand = (raw, ti, basePen, forceUpper = false) => {
            const repPen = this.recentSet.has(raw) ? 1.4 : 0;
            const text = forceUpper && this.P.caseMode === "mixed" ? raw.toUpperCase() : this.caseForTone(raw, localTone);
            const w = this.word(text, E, o);
            setStart(w, cur);
            this.estimate(w, true);
            if (w.len > rem * 1.38) return;
            let sc = basePen + repPen;
            if (w.len >= rem * 0.65 && w.len <= rem * 1.38) {
              const f = Math.min(1.38, Math.max(0.72, (rem - 0.25) / w.len));
              this.setStretch(w, f);
              setStart(w, cur);
              sc = -3.0 + Math.abs(Math.log(f)) * 1.2 + repPen * 0.7;
            } else if (w.len > rem) {
              return;
            }
            if (this.fits(w)) {
              if (!best || sc < best.score) best = { w, ti, raw, score: sc };
            }
          };
          for (let ti = 0; ti < searchN; ti++) {
            tryCand(this.rawFiller(ti), ti, ti * 0.02);
            if (best && best.score < -2.6) break;
          }
          if ((!best || best.score > -1.0) && rem < 9 * E) {
            const byLen = this.fillersByLen, lim = Math.min(byLen.length, 60);
            const off = (this.rnd() * lim) | 0;
            for (let si = 0; si < 28; si++) {
              const raw = byLen[(off + si) % lim];
              if (this.recentSet.has(raw) && si < 20) continue;
              tryCand(raw, -1, 0.25 + si * 0.015, localTone > 0.16);
              if (best && best.score < -2.4) break;
            }
          }
          // Fallback: if a descender/umlaut from the row above blocked mixed-case, retry pure UPPERCASE!
          if (!best && this.P.caseMode === "mixed") {
            for (let ti = 0; ti < 10; ti++) {
              tryCand(this.rawFiller(ti), ti, ti * 0.03, true);
              if (best) break;
            }
          }
          if (!best) {
            // NEVER abandon the rest of the row! Flush current segment and step past the local obstacle.
            flushSeg(cur);
            cur += Math.max(stepAlong, E * 0.45);
            segStart = cur;
            continue;
          }
          this.place(best.w, "row");
          if (best.ti >= 0) this.takeRaw(best.ti); else this.noteUsed(best.raw);
          seg.push(best.w);
          const usedH = Math.ceil(((best.w.h1 - best.w.h0) + 2 * padE) * 2) / 2 + 0.1;
          if (usedH > rowMaxH) rowMaxH = Math.min(basePitch * 1.14, 0.7 * rowMaxH + 0.3 * usedH);
          cur += best.w.len + sp;
        }
        flushSeg(runEnd);
      }
      a += Math.max(basePitch, rowMaxH);
      if ((li & 3) === 0) {
        this.onProgress?.(stage, a / across);
        await yieldNow();
        if (this.shouldStop?.()) return;
      }
    }
  }

  justifySeg(seg, s0, sEnd, sp, setStart) {
    const targetSpan = sEnd - s0 - 0.3;
    let curSpan = -sp;
    for (const w of seg) curSpan += w.len + sp;
    if (curSpan <= 0) return;
    const ideal = targetSpan / curSpan;
    const maxStretch = seg.length >= 2 ? 1.44 : 1.38;
    if (ideal <= 1.015 || ideal > maxStretch) return;
    const orig = seg.map((w) => [w.stretch, w.X0, w.Y0]);
    for (const w of seg) this.unmark(w);
    let ok = true, s = s0;
    for (let i = 0; i < seg.length; i++) {
      const w = seg[i];
      this.setStretch(w, orig[i][0] * ideal);
      setStart(w, s);
      if (!this.fits(w)) { ok = false; break; }
      s += w.len + sp * Math.min(1.25, ideal);
    }
    if (ok) { for (const w of seg) this.remark(w); return; }
    for (let i = 0; i < seg.length; i++) {
      const w = seg[i];
      this.setStretch(w, orig[i][0]);
      w.X0 = orig[i][1]; w.Y0 = orig[i][2];
      this.remark(w);
    }
  }

  // ----- 4. Multi-Word Strip & Pocket Gap Filler (eliminates moats & crevices around big words) -----
  async fillPockets(stage) {
    const F = this.font, P = this.P;
    const shrink = P.gapFill ? (P.shrink ?? 0.5) : 1.0;
    const passShrinks = P.gapFill
      ? [Math.max(shrink, 0.74), shrink, Math.min(shrink, 0.44)]
      : [1.0];
    const capFrac = F.cap / F.upem;
    const ds = 2; // 2 layout units (4 sub-pixels in 2× Occ) — catches tight 6-12px moats!
    const pw = Math.floor(this.occ.W / ds), ph = Math.floor(this.occ.H / ds);
    const heights = new Int32Array(pw);
    const spStack = [];
    const seenW = Math.ceil(this.occ.W / 5), seenH = Math.ceil(this.occ.H / 5);
    const seen = new Uint8Array(seenW * seenH);
    const occS = this.occ.s, oW = this.occ.sw;

    for (let pass = 0; pass < passShrinks.length; pass++) {
      const EminAllow = this.Emin * passShrinks[pass];
      const minH = Math.max(4, Math.floor(EminAllow * capFrac));
      const pockets = [];
      heights.fill(0);
      seen.fill(0);
      const occA = this.occ.a;

      for (let y = 0; y < ph; y++) {
        const oy = y * ds * occS;
        const r0 = oy * oW, r1 = (oy + 2) * oW;
        for (let x = 0; x < pw; x++) {
          const ox = x * ds * occS;
          const busy = occA[r0 + ox] || occA[r0 + ox + 2] || occA[r1 + ox] || occA[r1 + ox + 2];
          heights[x] = busy ? 0 : heights[x] + 1;
        }
        spStack.length = 0;
        for (let x = 0; x <= pw; x++) {
          const h = x < pw ? heights[x] : 0;
          let start = x;
          while (spStack.length && spStack[spStack.length - 1][1] > h) {
            const [sx, sh] = spStack.pop();
            const rw = (x - sx) * ds, rh = sh * ds;
            if (Math.min(rw, rh) >= minH && Math.max(rw, rh) >= minH * 1.45) {
              const px = sx * ds, py = (y + 1 - sh) * ds;
              const cx = ((px + rw * 0.5) / 5) | 0, cy = ((py + rh * 0.5) / 5) | 0;
              const si = cy * seenW + cx;
              if (!seen[si]) {
                seen[si] = 1;
                pockets.push({ x: px, y: py, w: rw, h: rh, area: rw * rh });
              }
            }
            start = sx;
          }
          if (!spStack.length || spStack[spStack.length - 1][1] < h) spStack.push([start, h]);
        }
      }

      pockets.sort((a, b) => b.area - a.area);
      const limit = Math.min(pockets.length, 4200);
      let placed = 0, t0 = performance.now();
      const padBase = 0.28;

      for (let i = 0; i < limit; i++) {
        const pk = pockets[i];
        if (this.occ.at(pk.x + pk.w * 0.5, pk.y + pk.h * 0.5)) continue;
        const aspect = pk.w / Math.max(1, pk.h);
        const tryHorizFirst = aspect >= 0.85;
        const dirsToTry = (aspect >= 0.65 && aspect <= 1.55)
          ? (tryHorizFirst ? [true, false] : [false, true])
          : [pk.w >= pk.h];

        let didPocket = false;
        for (const horiz of dirsToTry) {
          if (didPocket) break;
          if (!horiz && P.rot <= 0.02) continue;
          if (horiz && P.rot >= 0.98) continue;
          const o = horiz ? 0 : (this.rnd() < 0.5 ? 1 : -1);
          const across = horiz ? pk.h : pk.w;
          const along = horiz ? pk.w : pk.h;
          const Efit = (across - padBase * 2) / (capFrac * 1.04);
          const E = Math.min(this.Emin * 1.18, Efit);
          if (E < EminAllow * 0.94) continue;
          const k = E / F.upem;
          const spW = this.space.advD[16] * this.spaceScale * k;

          // Elongated moat/strip: pack a full multi-word mini-row flush from end to end!
          if (along >= across * 2.3 && along >= E * 2.2) {
            let cur = padBase;
            const seg = [];
            const setStripPos = (w, s) => {
              const [bw, bh] = this.box(w);
              if (horiz) this.anchor(w, pk.x + s, pk.y + (pk.h - bh) * 0.5);
              else if (o === 1) this.anchor(w, pk.x + (pk.w - bw) * 0.5, pk.y + s);
              else this.anchor(w, pk.x + (pk.w - bw) * 0.5, pk.y + pk.h - s - bh);
            };
            while (cur < along - E * 0.65) {
              const rem = along - padBase - cur;
              if (rem < E * 0.65) break;
              const px = horiz ? pk.x + cur + Math.min(rem * 0.5, E) : pk.x + pk.w * 0.5;
              const py = horiz ? pk.y + pk.h * 0.5 : (o === 1 ? pk.y + cur + Math.min(rem * 0.5, E) : pk.y + pk.h - cur - Math.min(rem * 0.5, E));
              const tone = this.sampleT(px, py);
              let best = null;
              const tryW = (raw, ti) => {
                const repPen = this.recentSet.has(raw) ? 1.2 : 0;
                const text = P.caseMode === "mixed" ? (E < this.Emin * 0.96 || tone > 0.16 ? raw.toUpperCase() : raw) : variant(raw, P.caseMode);
                const w = this.word(text, E, o);
                setStripPos(w, cur);
                this.estimate(w, false);
                const [bw, bh] = this.box(w);
                const wAlong = horiz ? bw : bh;
                if (wAlong > rem * 1.38) return;
                let sc = repPen;
                if (wAlong >= rem * 0.62) {
                  const f = Math.min(1.38, Math.max(0.72, (rem - 0.2) / wAlong));
                  this.setStretch(w, w.stretch * f);
                  sc = -2.5 + Math.abs(Math.log(f)) + repPen * 0.7;
                } else if (wAlong > rem) {
                  return;
                }
                const [bw2, bh2] = this.box(w);
                if ((horiz ? bh2 : bw2) > across + 0.2) return;
                setStripPos(w, cur);
                if (this.fits(w) && (!best || sc < best.sc)) best = { w, ti, raw, sc, wAlong: horiz ? bw2 : bh2 };
              };
              for (let ti = 0; ti < 10; ti++) { tryW(this.rawFiller(ti), ti); if (best && best.sc < -2.1) break; }
              if ((!best || best.sc > -0.5) && rem < 8 * E) {
                const byLen = this.fillersByLen, lim = Math.min(byLen.length, 60), off = (this.rnd() * lim) | 0;
                for (let si = 0; si < 24; si++) { tryW(byLen[(off + si) % lim], -1); if (best && best.sc < -2.0) break; }
              }
              if (!best) break;
              this.place(best.w, "gap");
              if (best.ti >= 0) this.takeRaw(best.ti); else this.noteUsed(best.raw);
              seg.push(best.w);
              cur += best.wAlong + spW;
              placed++;
              didPocket = true;
            }
            if (seg.length) {
              const segSpan = cur - spW - padBase;
              const ideal = (along - padBase * 2) / Math.max(1e-6, segSpan);
              if (ideal > 1.02 && ideal <= 1.42) {
                const orig = seg.map((w) => [w.stretch, w.X0, w.Y0]);
                for (const w of seg) this.unmark(w);
                let ok = true, s = padBase;
                for (let si = 0; si < seg.length; si++) {
                  const w = seg[si];
                  this.setStretch(w, orig[si][0] * ideal);
                  setStripPos(w, s);
                  if (!this.fits(w)) { ok = false; break; }
                  const [bw, bh] = this.box(w);
                  s += (horiz ? bw : bh) + spW * Math.min(1.25, ideal);
                }
                if (ok) { for (const w of seg) this.remark(w); }
                else {
                  for (let si = 0; si < seg.length; si++) {
                    const w = seg[si];
                    this.setStretch(w, orig[si][0]); w.X0 = orig[si][1]; w.Y0 = orig[si][2];
                    this.remark(w);
                  }
                }
              }
            }
            continue;
          }

          // Compact pocket: try full Efit first, then 0.78× Efit for square-ish wedges!
          const tone = this.sampleT(pk.x + pk.w * 0.5, pk.y + pk.h * 0.5);
          let chosen = null;
          const eTries = E * 0.78 >= EminAllow * 0.94 ? [E, E * 0.78] : [E];
          for (const Ep of eTries) {
            if (chosen) break;
            const tryPocketWord = (raw, ti, allowRep = false) => {
              if (!allowRep && this.recentSet.has(raw)) return false;
              const text = P.caseMode === "mixed" ? (Ep < this.Emin * 0.96 || tone > 0.16 ? raw.toUpperCase() : raw) : variant(raw, P.caseMode);
              const w = this.word(text, Ep, o);
              this.anchor(w, pk.x + padBase, pk.y + padBase);
              this.estimate(w, false);
              const [bw, bh] = this.box(w);
              const wAlong = horiz ? bw : bh;
              if (wAlong > along * 1.40 || wAlong < along * 0.22) return false;
              if (wAlong > along * 0.58) {
                const f = Math.min(1.40, Math.max(0.70, (along - padBase * 2) / wAlong));
                this.setStretch(w, w.stretch * f);
              }
              const [bw2, bh2] = this.box(w);
              if (bw2 > pk.w || bh2 > pk.h) return false;
              this.anchor(w, pk.x + (pk.w - bw2) * 0.5, pk.y + (pk.h - bh2) * 0.5);
              if (this.fits(w)) { chosen = { w, ti, raw }; return true; }
              return false;
            };
            for (let ti = 0; ti < 14 && !chosen; ti++) tryPocketWord(this.rawFiller(ti), ti);
            if (!chosen) {
              const byLen = this.fillersByLen, lim = Math.min(byLen.length, 55);
              const off = (this.rnd() * lim) | 0;
              for (let si = 0; si < 22 && !chosen; si++) tryPocketWord(byLen[(off + si) % lim], -1, si >= 14);
            }
          }
          if (chosen) {
            this.place(chosen.w, "gap");
            if (chosen.ti >= 0) this.takeRaw(chosen.ti); else this.noteUsed(chosen.raw);
            placed++;
            didPocket = true;
          }
        }
        if (performance.now() - t0 > 40) {
          this.onProgress?.(stage, (pass + i / Math.max(1, limit)) / passShrinks.length);
          await yieldNow(); t0 = performance.now();
          if (this.shouldStop?.()) return;
        }
      }
      if (!placed && pass > 0) break;
    }
  }

  async inflate(stage) {
    const order = this.words.map((_, i) => i);
    for (let i = order.length - 1; i > 0; i--) {
      const j = (this.rnd() * (i + 1)) | 0;
      [order[i], order[j]] = [order[j], order[i]];
    }
    let t0 = performance.now(), grown = 0;
    const anchors = [[0.5, 0.5], [0, 0], [1, 1]];
    for (let n = 0; n < order.length; n++) {
      const wi = order[n], w = this.words[wi];
      if (w.kind === "top") continue;
      const maxF = ((w.target ?? this.Emin) * (1 + Math.max(0.15, this.P.freedom))) / w.E;
      const [x0, y0, x1, y1] = this.bbox(w);
      this.unmark(w);
      let done = false;
      if (maxF > 1.06) {
        for (const f of [1.18, 1.09]) {
          if (f > maxF) continue;
          const g = this.word(w.text, w.E * f, w.o, w.stretch);
          for (const [ax, ay] of anchors) {
            const [bw, bh] = this.box(g);
            this.anchor(g, x0 + (x1 - x0) * ax - bw * ax, y0 + (y1 - y0) * ay - bh * ay);
            this.estimate(g, false);
            const [cw, ch] = this.box(g);
            this.anchor(g, x0 + (x1 - x0) * ax - cw * ax, y0 + (y1 - y0) * ay - ch * ay);
            if (this.fits(g)) {
              g.kind = w.kind; g.target = w.target;
              this.remark(g); this.words[wi] = g;
              done = true; grown++; break;
            }
          }
          if (done) break;
        }
      }
      // If vertical space is tight, close horizontal side seams by scaling existing advances directly!
      // (Save/restore exact L.A array so rollback NEVER alters original letter widths!)
      if (!done && w.stretch < 1.32) {
        const origS = w.stretch, oX = w.X0, oY = w.Y0;
        const origA = w.letters.map((L) => L.A);
        for (const sf of [1.16, 1.08]) {
          const ns = origS * sf;
          if (ns > 1.38) continue;
          w.stretch = ns;
          for (let li = 0; li < w.letters.length; li++) w.letters[li].A = origA[li] * sf;
          this.relayout(w);
          const [cw, ch] = this.box(w);
          let ok = false;
          for (const [ax, ay] of anchors) {
            this.anchor(w, x0 + (x1 - x0) * ax - cw * ax, y0 + (y1 - y0) * ay - ch * ay);
            if (this.fits(w)) { ok = true; break; }
          }
          if (ok) { this.remark(w); done = true; grown++; break; }
          w.stretch = origS; w.X0 = oX; w.Y0 = oY;
          for (let li = 0; li < w.letters.length; li++) w.letters[li].A = origA[li];
          this.relayout(w);
        }
      }
      if (!done) this.remark(w);
      if (performance.now() - t0 > 40) {
        this.onProgress?.(stage, n / order.length);
        await yieldNow(); t0 = performance.now();
        if (this.shouldStop?.()) return;
      }
    }
    this.grown = grown;
  }

  // ----- 5. Fast Exact 2D Shape-Aware Weight Optimisation (DBS) -----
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
    const c = L.c, k = w.k, ext = L.A / Math.max(1, c.minAdv);
    const fx0 = c.bx0 * ext, fx1 = c.bx1 * ext, fy0 = c.by0, fy1 = c.by1;
    let ox, oy;
    if (w.o === 0) { ox = w.X0 + L.s; oy = w.Y0; }
    else if (w.o === 1) { ox = w.X0; oy = w.Y0 + L.s; }
    else { ox = w.X0; oy = w.Y0 - L.s; }

    let X0, X1, Y0, Y1;
    if (w.o === 0) { X0 = ox + fx0 * k; X1 = ox + fx1 * k; Y0 = oy - fy1 * k; Y1 = oy - fy0 * k; }
    else if (w.o === 1) { X0 = ox + fy0 * k; X1 = ox + fy1 * k; Y0 = oy + fx0 * k; Y1 = oy + fx1 * k; }
    else { X0 = ox - fy1 * k; X1 = ox - fy0 * k; Y0 = oy - fx1 * k; Y1 = oy - fx0 * k; }

    const gx0 = Math.max(0, Math.floor(X0 / g)), gx1 = Math.min(this.Wg, Math.ceil(X1 / g));
    const gy0 = Math.max(0, Math.floor(Y0 / g)), gy1 = Math.min(this.Hg, Math.ceil(Y1 / g));
    const gw = gx1 - gx0, gh = gy1 - gy0;
    if (gw <= 0 || gh <= 0) return null;

    const colF = new Float32Array(2 * gw), rowF = new Float32Array(2 * gh);
    for (let i = 0; i < gw; i++) {
      const a = (gx0 + i) * g, b = a + g;
      if (w.o === -1) { colF[2 * i] = (ox - b) / k; colF[2 * i + 1] = (ox - a) / k; }
      else { colF[2 * i] = (a - ox) / k; colF[2 * i + 1] = (b - ox) / k; }
    }
    for (let j = 0; j < gh; j++) {
      const a = (gy0 + j) * g, b = a + g;
      if (w.o === 1) { rowF[2 * j] = (a - oy) / k; rowF[2 * j + 1] = (b - oy) / k; }
      else { rowF[2 * j] = (oy - b) / k; rowF[2 * j + 1] = (oy - a) / k; }
    }
    const xF = w.o === 0 ? colF : rowF, yF = w.o === 0 ? rowF : colF;
    const ay = new Float32Array(yF.length);
    for (let i = 0; i < yF.length; i += 2) { ay[i] = (c.by1 - yF[i + 1]) * sa; ay[i + 1] = (c.by1 - yF[i]) * sa; }

    const feas = [], feasMask = new Uint8Array(NL);
    for (let l = 0; l < NL; l++) {
      if (this.font.feasible(c, l, L.A)) { feas.push(l); feasMask[l] = 1; }
    }
    if (!feas.length) { feas.push(L.l); feasMask[L.l] = 1; }
    if (!feasMask[L.l]) L.l = feas.reduce((b, l) => (Math.abs(l - L.l) < Math.abs(b - L.l) ? l : b), feas[0]);
    return { w, L, c, gx0, gy0, gw, gh, xF, ay, turned: w.o !== 0, sa, feas, feasMask, mask: null, mc: null };
  }

  maskInto(ll, l, out) {
    const { c, gw, gh, xF, ay, turned, sa } = ll;
    const aw = c.aw, ah = c.ah, r = c.advD[l] / ll.L.A;
    const a0 = l >> 1, S0 = c.sat[a0], S1 = (l & 1) ? c.sat[a0 + 1] : null;
    for (let j = 0; j < gh; j++) {
      const jgw = j * gw;
      for (let i = 0; i < gw; i++) {
        const xi = turned ? j : i, yi = turned ? i : j;
        const x0 = (xF[2 * xi] * r - c.bx0) * sa, x1 = (xF[2 * xi + 1] * r - c.bx0) * sa;
        const y0 = ay[2 * yi], y1 = ay[2 * yi + 1];
        const area = (x1 - x0) * (y1 - y0);
        let v = satAt(S0, aw, ah, x1, y1) - satAt(S0, aw, ah, x0, y1) - satAt(S0, aw, ah, x1, y0) + satAt(S0, aw, ah, x0, y0);
        if (S1) v = 0.5 * (v + satAt(S1, aw, ah, x1, y1) - satAt(S1, aw, ah, x0, y1) - satAt(S1, aw, ah, x1, y0) + satAt(S1, aw, ah, x0, y0));
        out[jgw + i] = area > 0 ? Math.min(1, Math.max(0, v / area)) : 0;
      }
    }
    return out;
  }

  levelMask(ll, l, out) {
    const n = ll.gw * ll.gh;
    if (!ll.mc) {
      ll.mc = new Uint8Array(NA * n);
      if (this.mtmp.length < n) this.mtmp = new Float32Array(n);
      for (let a = 0; a < NA; a++) {
        this.maskInto(ll, 2 * a, this.mtmp);
        const off = a * n;
        for (let i = 0; i < n; i++) ll.mc[off + i] = Math.round(this.mtmp[i] * 255);
      }
    }
    const mc = ll.mc, a = l >> 1, o = a * n;
    if (l & 1) { for (let i = 0; i < n; i++) out[i] = (mc[o + i] + mc[o + n + i]) * (1 / 510); }
    else { for (let i = 0; i < n; i++) out[i] = mc[o + i] * (1 / 255); }
    return out;
  }

  // Calibrate target T to the actual achieved post-layout packing density so highlights/shadows
  // never clip against unreachable coverage while preserving maximum perceptual contrast!
  calibrateTarget() {
    const N = this.Wg * this.Hg;
    const tLo = Math.max(0.008, this.lo * 0.55);
    const tHi = Math.min(0.78, Math.max(this.hi * 0.85, this.packed * 1.01));
    for (let i = 0; i < N; i++) this.T[i] = this.inkFor(this.enhanced[i], tLo, tHi);
  }

  initOptimiser() {
    const N = this.Wg * this.Hg, W = this.Wg, H = this.Hg, T = this.T;
    this.mtmp = new Float32Array(4096);
    this.buf = new Float32Array(4096);
    this.dbuf = new Float32Array(4096);
    this.tbuf = new Float32Array(4096);
    this.hbuf = new Float32Array(16384);
    this.d2buf = new Float32Array(2048);
    this.t2buf = new Float32Array(2048);
    this.h2buf = new Float32Array(8192);
    this.R = new Float32Array(N);

    // Fast shape-aware pre-initialisation (7 evals/letter instead of 13)
    for (const ll of this.LL) {
      const n = ll.gw * ll.gh;
      this.grow(n);
      let bestL = ll.L.l, bestE = Infinity;
      const evalL = (l) => {
        if (l < 0 || l >= NL || !ll.feasMask[l]) return;
        this.levelMask(ll, l, this.buf);
        let e = 0;
        for (let j = 0; j < ll.gh; j++) {
          const rT = (ll.gy0 + j) * W + ll.gx0, rM = j * ll.gw;
          for (let i = 0; i < ll.gw; i++) {
            const d = this.buf[rM + i] - T[rT + i];
            e += d * d;
          }
        }
        if (e < bestE) { bestE = e; bestL = l; }
      };
      for (let l = 0; l < NL; l += 8) evalL(l);
      let mid = bestL;
      evalL(mid - 4); evalL(mid + 4);
      mid = bestL;
      evalL(mid - 2); evalL(mid + 2);
      ll.L.l = bestL;
      const m = this.levelMask(ll, bestL, new Float32Array(n));
      ll.mask = m;
      for (let j = 0; j < ll.gh; j++) {
        const oR = (ll.gy0 + j) * W + ll.gx0, oM = j * ll.gw;
        for (let i = 0; i < ll.gw; i++) this.R[oR + i] += m[oM + i];
      }
    }

    // 2-Scale Perceptual DBS:
    // Fine scale (w1 = 0.62, full grid) locks onto exact 2D glyph shapes & sharp eyes/teeth.
    // Coarse viewing scale (w2 = 0.38, half-res grid) error-diffuses across gaps, spaces & large-letter
    // counters to directly maximize multi-scale Perceptual SNR!
    this.w1 = 0.62;
    this.w2 = 0.38;
    const sigma = Math.max(0.6, (this.P.blur * this.pitch) / this.g);
    this.kA = gauss1(sigma * Math.SQRT2);
    this.kB = gauss1(sigma);
    const X = new Float32Array(N);
    for (let i = 0; i < N; i++) X[i] = this.R[i] - T[i];
    this.C = blurG(X, W, H, this.kA);

    const W2 = (this.W2 = Math.ceil(W / 2)), H2 = (this.H2 = Math.ceil(H / 2));
    const X2 = new Float32Array(W2 * H2);
    for (let y = 0; y < H; y++) {
      const r2 = (y >> 1) * W2, r1 = y * W;
      for (let x = 0; x < W; x++) X2[r2 + (x >> 1)] += 0.25 * X[r1 + x];
    }
    const sigma2 = Math.max(1.0, (1.45 * this.pitch) / (2 * this.g));
    this.kA2 = gauss1(sigma2 * Math.SQRT2);
    this.kB2 = gauss1(sigma2);
    this.C2 = blurG(X2, W2, H2, this.kA2);
  }

  loss() {
    const W = this.Wg, H = this.Hg, N = W * H, X = new Float32Array(N);
    for (let i = 0; i < N; i++) X[i] = this.R[i] - this.T[i];
    const B = blurG(X, W, H, this.kB);
    let s1 = 0;
    for (let i = 0; i < N; i++) s1 += B[i] * B[i];
    const W2 = this.W2, H2 = this.H2, N2 = W2 * H2, X2 = new Float32Array(N2);
    for (let y = 0; y < H; y++) {
      const r2 = (y >> 1) * W2, r1 = y * W;
      for (let x = 0; x < W; x++) X2[r2 + (x >> 1)] += 0.25 * X[r1 + x];
    }
    const B2 = blurG(X2, W2, H2, this.kB2);
    let s2 = 0;
    for (let i = 0; i < N2; i++) s2 += B2[i] * B2[i];
    return this.w1 * (s1 / N) + this.w2 * (s2 / N2);
  }

  // Multi-scale Perceptual Signal-to-Noise Ratio (dB):
  // Converts blurred rendered luminance R_s into perceptual L* lightness/darkness (matching how
  // the human eye perceives the print/screen!) and decomposes it orthogonally against the original
  // photo `this.dark` into true photo signal vs uncorrelated rendering noise (gaps, seams, clutter).
  // Evaluated at fine (0.6× pitch), medium (1.2× pitch), and thumbnail/far (2.4× pitch) scales.
  measureSNR() {
    const W = this.Wg, H = this.Hg, N = W * H;
    const pCell = this.pitch / this.g;
    const I = this.dark, R = this.R, T = this.T, inv = this.P.inverted;
    const toPerc = (y) => {
      const c = y < 0 ? 0 : y > 1 ? 1 : y;
      return inv ? Lstar(c) / 100 : 1 - Lstar(1 - c) / 100;
    };

    const atScale = (mult) => {
      const k = gauss1(Math.max(0.7, mult * pCell));
      const Rs = blurG(R, W, H, k, true);
      const Is = blurG(I, W, H, k, true);
      const Ts = blurG(T, W, H, k, true);
      const Ps = new Float32Array(N);
      let mP = 0, mR = 0, mI = 0, mT = 0;
      for (let i = 0; i < N; i++) {
        const p = (Ps[i] = toPerc(Rs[i]));
        mP += p; mR += Rs[i]; mI += Is[i]; mT += Ts[i];
      }
      mP /= N; mR /= N; mI /= N; mT /= N;
      let vP = 0, vR = 0, vI = 0, vT = 0, covPI = 0, covRI = 0, mseT = 0;
      for (let i = 0; i < N; i++) {
        const dp = Ps[i] - mP, dr = Rs[i] - mR, di = Is[i] - mI, dt = Ts[i] - mT, et = Rs[i] - Ts[i];
        vP += dp * dp; vR += dr * dr; vI += di * di; vT += dt * dt;
        covPI += dp * di; covRI += dr * di; mseT += et * et;
      }
      const rP = vP > 1e-12 && vI > 1e-12 ? Math.max(0, covPI / Math.sqrt(vP * vI)) : 0;
      const rP2 = Math.min(0.999999, rP * rP);
      const photoDb = 10 * Math.log10(rP2 / Math.max(1e-9, 1 - rP2));
      const rRaw = vR > 1e-12 && vI > 1e-12 ? Math.max(0, covRI / Math.sqrt(vR * vI)) : 0;
      const rRaw2 = Math.min(0.999999, rRaw * rRaw);
      const rawDb = 10 * Math.log10(rRaw2 / Math.max(1e-9, 1 - rRaw2));
      const targetDb = 10 * Math.log10(Math.max(1e-9, vT) / Math.max(1e-9, mseT));
      const contrast = vI > 1e-12 ? covPI / vI : 0;
      return { photoDb, rawDb, targetDb, r: rP, contrast };
    };

    const fine = atScale(0.6);
    const med = atScale(1.2);
    const far = atScale(2.4);
    const composite = 0.25 * fine.photoDb + 0.40 * med.photoDb + 0.35 * far.photoDb;
    const rawComposite = 0.25 * fine.rawDb + 0.40 * med.rawDb + 0.35 * far.rawDb;
    const targetComposite = 0.25 * fine.targetDb + 0.40 * med.targetDb + 0.35 * far.targetDb;
    return {
      db: +composite.toFixed(2),
      rawDb: +rawComposite.toFixed(2),
      targetDb: +targetComposite.toFixed(2),
      fine: +fine.photoDb.toFixed(2),
      med: +med.photoDb.toFixed(2),
      far: +far.photoDb.toFixed(2),
      rMed: +med.r.toFixed(4),
      contrast: +med.contrast.toFixed(3),
    };
  }

  packing() {
    const N = this.Wg * this.Hg, hi = new Float32Array(N), W = this.Wg;
    for (const ll of this.LL) {
      const n = ll.gw * ll.gh;
      this.grow(n);
      const b = this.levelMask(ll, ll.feas[ll.feas.length - 1], this.buf);
      for (let j = 0; j < ll.gh; j++) {
        const oR = (ll.gy0 + j) * W + ll.gx0, oM = j * ll.gw;
        for (let i = 0; i < ll.gw; i++) hi[oR + i] = Math.min(1, hi[oR + i] + b[oM + i]);
      }
    }
    let s = 0;
    for (let i = 0; i < N; i++) s += hi[i];
    return s / N;
  }

  grow(n) {
    if (this.buf.length < n) {
      this.buf = new Float32Array(n);
      this.dbuf = new Float32Array(n);
      this.tbuf = new Float32Array(n);
    }
  }

  delta(ll, D) {
    const { gw, gh, gx0, gy0 } = ll, W = this.Wg, C = this.C, k = this.kA, r = (k.length - 1) >> 1, tmp = this.tbuf;
    let lin = 0;
    for (let j = 0; j < gh; j++) {
      const oC = (gy0 + j) * W + gx0, oD = j * gw;
      for (let i = 0; i < gw; i++) lin += C[oC + i] * D[oD + i];
    }
    for (let j = 0; j < gh; j++) {
      const oD = j * gw;
      for (let i = 0; i < gw; i++) {
        let a = 0;
        const lo = -r > -i ? -r : -i, hi = r < gw - 1 - i ? r : gw - 1 - i;
        for (let t = lo; t <= hi; t++) a += k[t + r] * D[oD + i + t];
        tmp[oD + i] = a;
      }
    }
    let q = 0;
    for (let j = 0; j < gh; j++) {
      const oD = j * gw;
      const lo = -r > -j ? -r : -j, hi = r < gh - 1 - j ? r : gh - 1 - j;
      for (let i = 0; i < gw; i++) {
        const d = D[oD + i];
        if (d === 0) continue;
        let a = 0;
        for (let t = lo; t <= hi; t++) a += k[t + r] * tmp[(j + t) * gw + i];
        q += d * a;
      }
    }
    const d1 = 2 * lin + q;

    // Coarse half-res perceptual viewing-scale term (error-diffuses across gaps & spaces!)
    const cx0 = gx0 >> 1, cy0 = gy0 >> 1;
    const cx1 = (gx0 + gw - 1) >> 1, cy1 = (gy0 + gh - 1) >> 1;
    const cw = cx1 - cx0 + 1, ch = cy1 - cy0 + 1, cn = cw * ch;
    if (this.d2buf.length < cn) { this.d2buf = new Float32Array(cn); this.t2buf = new Float32Array(cn); }
    const D2 = this.d2buf, tmp2 = this.t2buf;
    for (let i = 0; i < cn; i++) D2[i] = 0;
    for (let j = 0; j < gh; j++) {
      const r2 = (((gy0 + j) >> 1) - cy0) * cw, r1 = j * gw;
      for (let i = 0; i < gw; i++) D2[r2 + (((gx0 + i) >> 1) - cx0)] += 0.25 * D[r1 + i];
    }
    const W2 = this.W2, C2 = this.C2, k2 = this.kA2, r2 = (k2.length - 1) >> 1;
    let lin2 = 0;
    for (let j = 0; j < ch; j++) {
      const oC = (cy0 + j) * W2 + cx0, oD = j * cw;
      for (let i = 0; i < cw; i++) lin2 += C2[oC + i] * D2[oD + i];
    }
    for (let j = 0; j < ch; j++) {
      const oD = j * cw;
      for (let i = 0; i < cw; i++) {
        let a = 0;
        const lo = -r2 > -i ? -r2 : -i, hi = r2 < cw - 1 - i ? r2 : cw - 1 - i;
        for (let t = lo; t <= hi; t++) a += k2[t + r2] * D2[oD + i + t];
        tmp2[oD + i] = a;
      }
    }
    let q2 = 0;
    for (let j = 0; j < ch; j++) {
      const oD = j * cw;
      const lo = -r2 > -j ? -r2 : -j, hi = r2 < ch - 1 - j ? r2 : ch - 1 - j;
      for (let i = 0; i < cw; i++) {
        const d = D2[oD + i];
        if (d === 0) continue;
        let a = 0;
        for (let t = lo; t <= hi; t++) a += k2[t + r2] * tmp2[(j + t) * cw + i];
        q2 += d * a;
      }
    }
    return this.w1 * d1 + 4 * this.w2 * (2 * lin2 + q2);
  }

  apply(ll, D) {
    const { gw, gh, gx0, gy0 } = ll, W = this.Wg, H = this.Hg, k = this.kA, r = (k.length - 1) >> 1;
    for (let j = 0; j < gh; j++) {
      const oR = (gy0 + j) * W + gx0, oD = j * gw;
      for (let i = 0; i < gw; i++) this.R[oR + i] += D[oD + i];
    }
    const ew = gw + 2 * r, eh = gh + 2 * r;
    if (this.hbuf.length < ew * gh) this.hbuf = new Float32Array(ew * gh);
    const h = this.hbuf;
    for (let j = 0; j < gh; j++) {
      const oD = j * gw, oH = j * ew;
      for (let i = 0; i < ew; i++) {
        let a = 0;
        const x = i - r;
        const lo = -r > x - (gw - 1) ? -r : x - (gw - 1);
        const hi = r < x ? r : x;
        for (let t = lo; t <= hi; t++) a += k[t + r] * D[oD + x - t];
        h[oH + i] = a;
      }
    }
    for (let j = 0; j < eh; j++) {
      const Y = gy0 + j - r;
      if (Y < 0 || Y >= H) continue;
      const y = j - r;
      const lo = -r > y - (gh - 1) ? -r : y - (gh - 1);
      const hi = r < y ? r : y;
      const rowC = Y * W;
      for (let i = 0; i < ew; i++) {
        const X = gx0 + i - r;
        if (X < 0 || X >= W) continue;
        let a = 0;
        for (let t = lo; t <= hi; t++) a += k[t + r] * h[(y - t) * ew + i];
        this.C[rowC + X] += a;
      }
    }

    // Update coarse half-res C2
    const cx0 = gx0 >> 1, cy0 = gy0 >> 1;
    const cx1 = (gx0 + gw - 1) >> 1, cy1 = (gy0 + gh - 1) >> 1;
    const cw = cx1 - cx0 + 1, ch = cy1 - cy0 + 1, cn = cw * ch;
    if (this.d2buf.length < cn) this.d2buf = new Float32Array(cn);
    const D2 = this.d2buf;
    for (let i = 0; i < cn; i++) D2[i] = 0;
    for (let j = 0; j < gh; j++) {
      const r2 = (((gy0 + j) >> 1) - cy0) * cw, r1 = j * gw;
      for (let i = 0; i < gw; i++) D2[r2 + (((gx0 + i) >> 1) - cx0)] += 0.25 * D[r1 + i];
    }
    const W2 = this.W2, H2 = this.H2, k2 = this.kA2, r2 = (k2.length - 1) >> 1;
    const ew2 = cw + 2 * r2, eh2 = ch + 2 * r2;
    if (this.h2buf.length < ew2 * ch) this.h2buf = new Float32Array(ew2 * ch);
    const h2 = this.h2buf;
    for (let j = 0; j < ch; j++) {
      const oD = j * cw, oH = j * ew2;
      for (let i = 0; i < ew2; i++) {
        let a = 0;
        const x = i - r2;
        const lo = -r2 > x - (cw - 1) ? -r2 : x - (cw - 1);
        const hi = r2 < x ? r2 : x;
        for (let t = lo; t <= hi; t++) a += k2[t + r2] * D2[oD + x - t];
        h2[oH + i] = a;
      }
    }
    for (let j = 0; j < eh2; j++) {
      const Y = cy0 + j - r2;
      if (Y < 0 || Y >= H2) continue;
      const y = j - r2;
      const lo = -r2 > y - (ch - 1) ? -r2 : y - (ch - 1);
      const hi = r2 < y ? r2 : y;
      const rowC = Y * W2;
      for (let i = 0; i < ew2; i++) {
        const X = cx0 + i - r2;
        if (X < 0 || X >= W2) continue;
        let a = 0;
        for (let t = lo; t <= hi; t++) a += k2[t + r2] * h2[(y - t) * ew2 + i];
        this.C2[rowC + X] += a;
      }
    }
  }

  visit(ll, steps = [8, 4, 2, 1]) {
    const n = ll.gw * ll.gh;
    this.grow(n);
    const m1 = this.buf, D = this.dbuf, m0 = ll.mask, L = ll.L, feasMask = ll.feasMask;
    let cur = L.l, bestL = cur, bestD = 0;
    const tryLvl = (l) => {
      if (l < 0 || l >= NL || l === L.l || !feasMask[l]) return false;
      this.levelMask(ll, l, m1);
      for (let i = 0; i < n; i++) D[i] = m1[i] - m0[i];
      const d = this.delta(ll, D);
      if (d < bestD - 1e-12) { bestD = d; bestL = l; return true; }
      return false;
    };
    for (let si = 0; si < steps.length; si++) {
      const step = steps[si];
      const a = tryLvl(cur - step);
      const b = tryLvl(cur + step);
      if (a || b) cur = bestL;
    }
    if (bestL !== L.l) {
      const m = this.levelMask(ll, bestL, new Float32Array(n));
      for (let i = 0; i < n; i++) D[i] = m[i] - m0[i];
      this.apply(ll, D);
      ll.mask = m;
      L.l = bestL;
      return bestD;
    }
    return 0;
  }

  async optimise(sweeps, stage) {
    const schedules = [[6, 3, 1], [2, 1], [1]];
    for (let s = 0; s < sweeps; s++) {
      const steps = schedules[Math.min(s, schedules.length - 1)];
      const order = this.LL.map((_, i) => i);
      for (let i = order.length - 1; i > 0; i--) {
        const j = (this.rnd() * (i + 1)) | 0;
        [order[i], order[j]] = [order[j], order[i]];
      }
      let changed = 0, t0 = performance.now();
      for (let i = 0; i < order.length; i++) {
        if (this.visit(this.LL[order[i]], steps) < 0) changed++;
        if (performance.now() - t0 > 40) {
          this.onProgress?.(stage, (s + i / order.length) / sweeps);
          await yieldNow(); t0 = performance.now();
          if (this.shouldStop?.()) return;
        }
      }
      if (changed < this.LL.length * 0.01) break;
    }
  }

  // ----- 6. Optional refinement -----
  async refine(ms, stage) {
    const movable = this.words.filter((w) => w.kind !== "top");
    if (movable.length < 2) return;
    const t0 = performance.now();
    let tries = 0, kept = 0, tick = performance.now();
    while (performance.now() - t0 < ms) {
      tries++;
      const w1 = movable[(this.rnd() * movable.length) | 0];
      const raw = this.fillers[(this.rnd() * this.fillers.length) | 0];
      const [bx0, by0, bx1, by1] = this.bbox(w1);
      const tone = this.satBox(this.ST1, bx0, by0, bx1, by1);
      const text = this.caseForTone(raw, tone);
      if (text !== w1.text) {
        const n1 = this.inSlot(w1, text);
        if (n1 && this.exchange([w1], [n1])) {
          kept++;
          movable[movable.indexOf(w1)] = n1;
        }
      }
      if (performance.now() - tick > 40) {
        this.onProgress?.(stage, (performance.now() - t0) / ms, kept);
        await yieldNow(); tick = performance.now();
        if (this.shouldStop?.()) return;
      }
    }
    this.refineStats = { tries, kept };
  }

  inSlot(w, text) {
    const n = this.word(text, w.E, w.o);
    const [sx, sy] = this.toPage(w, 0, 0);
    n.X0 = w.X0; n.Y0 = w.Y0;
    this.estimate(n, true);
    const f = (n.stretch * w.len) / Math.max(1e-6, n.len);
    if (f < 0.8 || f > 1.3) return null;
    this.setStretch(n, f);
    const [nx, ny] = this.toPage(n, 0, 0);
    n.X0 += sx - nx; n.Y0 += sy - ny;
    n.kind = w.kind; n.target = w.target;
    return n;
  }

  exchange(olds, news) {
    for (const w of olds) this.unmark(w);
    const marked = [];
    for (const n of news) { if (!this.fits(n)) break; this.remark(n); marked.push(n); }
    if (marked.length < news.length) {
      for (const n of marked) this.unmark(n);
      for (const w of olds) this.remark(w);
      return false;
    }
    const r = (this.kA.length - 1) >> 1, r2 = (this.kA2.length - 1) >> 1, snaps = [];
    olds.forEach((w, i) => {
      const a = this.bbox(w), b = this.bbox(news[i]), g = this.g, m = r + 2 + Math.ceil((0.4 * w.E) / g);
      const X0 = Math.max(0, Math.floor(Math.min(a[0], b[0]) / g) - m);
      const Y0 = Math.max(0, Math.floor(Math.min(a[1], b[1]) / g) - m);
      const X1 = Math.min(this.Wg, Math.ceil(Math.max(a[2], b[2]) / g) + m);
      const Y1 = Math.min(this.Hg, Math.ceil(Math.max(a[3], b[3]) / g) + m);
      const R = [], C = [];
      for (let y = Y0; y < Y1; y++) {
        R.push(this.R.slice(y * this.Wg + X0, y * this.Wg + X1));
        C.push(this.C.slice(y * this.Wg + X0, y * this.Wg + X1));
      }
      const m2 = r2 + 2 + Math.ceil((0.4 * w.E) / (2 * g));
      const CX0 = Math.max(0, (Math.floor(Math.min(a[0], b[0]) / g) >> 1) - m2);
      const CY0 = Math.max(0, (Math.floor(Math.min(a[1], b[1]) / g) >> 1) - m2);
      const CX1 = Math.min(this.W2, (Math.ceil(Math.max(a[2], b[2]) / g) >> 1) + m2 + 1);
      const CY1 = Math.min(this.H2, (Math.ceil(Math.max(a[3], b[3]) / g) >> 1) + m2 + 1);
      const C2 = [];
      for (let y = CY0; y < CY1; y++) C2.push(this.C2.slice(y * this.W2 + CX0, y * this.W2 + CX1));
      snaps.push({ X0, Y0, R, C, CX0, CY0, C2 });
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
    for (const s of snaps.reverse()) {
      s.R.forEach((row, j) => {
        this.R.set(row, (s.Y0 + j) * this.Wg + s.X0);
        this.C.set(s.C[j], (s.Y0 + j) * this.Wg + s.X0);
      });
      s.C2.forEach((row, j) => {
        this.C2.set(row, (s.CY0 + j) * this.W2 + s.CX0);
      });
    }
    for (const n of news) this.unmark(n);
    for (const w of olds) this.remark(w);
    return false;
  }

  // ----- Main Pipeline -----
  async run() {
    const T = (this.times = {}), stop = () => this.shouldStop?.();
    let t = performance.now();
    const lap = (k) => { const n = performance.now(); T[k] = (T[k] || 0) + Math.round(n - t); this.onStage?.(k); t = performance.now(); };

    this.analyzeImage(); lap("importance"); this.onLayout?.();
    await yieldNow(); if (stop()) return false;
    await this.placeFeatured(); lap("featured"); if (stop()) return false;

    await this.adaptiveCloud(); lap("cascade"); if (stop()) return false;

    if (this.P.rot > 0.01) {
      await this.fillStrips(this.Emin, true, "columns", true, 0); lap("columns"); if (stop()) return false;
    }
    if (this.P.rot < 0.99) {
      await this.fillStrips(this.Emin, false, "rows", false, 0); lap("rows"); if (stop()) return false;
    }
    if (this.P.rot >= 0.99) {
      await this.fillStrips(this.Emin, true, "columns", false, 0); lap("columns+"); if (stop()) return false;
    }

    await this.fillPockets("gaps"); lap("gaps"); if (stop()) return false;
    await this.inflate("gaps"); lap("inflate"); if (stop()) return false;

    this.fillRatio = this.occ.fillRatio();
    this.gapShare = 1 - this.fillRatio;
    this.onLayout?.();

    this.prepareLetters();
    this.mtmp = new Float32Array(4096);
    this.buf = new Float32Array(4096);
    this.dbuf = new Float32Array(4096);
    this.tbuf = new Float32Array(4096);
    this.packed = this.packing();
    this.calibrateTarget();
    this.initOptimiser(); lap("prepare");
    this.loss0 = this.loss();

    await this.optimise(3, "weights"); lap("weights"); if (stop()) return false;
    this.loss1 = this.loss();
    this.onLayout?.();

    if (this.P.refineMs > 0) {
      await this.refine(this.P.refineMs, "refining"); if (stop()) return false;
      await this.optimise(1, "weights"); lap("refine");
    }
    this.loss2 = this.loss();
    this.snr = this.measureSNR();
    this.onStage?.("final");
    return true;
  }

  // ----- Drawing & SVG Export -----
  letterMatrix(w, L) {
    const k = w.k;
    if (w.o === 0) return [k, 0, 0, -k, w.X0 + L.s, w.Y0];
    if (w.o === 1) return [0, k, k, 0, w.X0, w.Y0 + L.s];
    return [0, -k, -k, 0, w.X0, w.Y0 - L.s];
  }

  draw(cx, s, ox, oy) {
    for (const w of this.words) {
      for (const L of w.letters) {
        if (L.c.empty) continue;
        const p = this.font.path(L.c, L.l, L.A);
        if (!p.p2) continue;
        const [a, b, c, d, e, f] = this.letterMatrix(w, L);
        cx.setTransform(s * a, s * b, s * c, s * d, ox + s * e, oy + s * f);
        cx.fill(p.p2);
      }
    }
    cx.setTransform(1, 0, 0, 1, 0, 0);
  }

  svgPath(s, ox, oy) {
    const out = [], num = (v) => +v.toFixed(2);
    for (const w of this.words) {
      for (const L of w.letters) {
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
    }
    return out.join(" ").replace(/ ?([MLQCZ]) ?/g, "$1");
  }
}
