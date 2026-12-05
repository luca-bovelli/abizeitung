"""Wolke ML core: what every approach shares, so they can be compared fairly.

    font      Anybody over its whole weight x width plane, as anti-aliased bitmaps (an atlas)
    render    a layout -> an ink image (0 = paper, 1 = full ink), differentiable in weight/width
    typeset   a "design field" (maps of size, turn, case, weight, width) -> a layout that obeys
              every hard rule: no overlaps, items never split, sizes inside each item's margin,
              shares of words inside a statistical margin, turns of 0 / +90 / -90 degrees
    judge     a layout's ink image vs the target, at several blur radii, normalised
    validate  re-checks the hard rules on a finished layout
    to_svg    exact outlines, one single path

Units: everything is in canvas pixels of the typesetting canvas (H x W). Ink space means
paper = 0 and full ink = 1 for both black-on-white and white-on-black; beyond the canvas
edge it is paper (0) for target and render alike.
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field as dfield

import numpy as np
import torch
import torch.nn.functional as F
from fontTools.pens.basePen import BasePen
from fontTools.ttLib import TTFont

WGHT = np.linspace(100, 900, 9)  # atlas samples of the weight axis
WDTH = np.linspace(50, 150, 9)  # ... and of the width axis
PX_EM = 48  # atlas pixels per em at the finest level
LEVELS = 4  # mip levels: 48, 24, 12, 6 px per em
BOX = (-0.06, 1.72, -0.34, 1.0)  # atlas box in em: x0, x1, y0 (below baseline), y1 (accents)
LEAD = 1.45  # line pitch in x-heights where rows are meant


# ---------------------------------------------------------------- font

class _PolyPen(BasePen):
    """Flattens outlines into closed polygons (font units)."""

    def __init__(self, glyphset):
        super().__init__(glyphset)
        self.contours, self.cur = [], None

    def _moveTo(self, p):
        self.cur = [p]

    def _lineTo(self, p):
        self.cur.append(p)

    def _curveToOne(self, p1, p2, p3):
        p0 = self.cur[-1]
        for t in np.linspace(0, 1, 9)[1:]:
            u = 1 - t
            self.cur.append((u**3 * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t**3 * p3[0],
                             u**3 * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t**3 * p3[1]))

    def _qCurveToOne(self, p1, p2):
        p0 = self.cur[-1]
        for t in np.linspace(0, 1, 7)[1:]:
            u = 1 - t
            self.cur.append((u * u * p0[0] + 2 * u * t * p1[0] + t * t * p2[0], u * u * p0[1] + 2 * u * t * p1[1] + t * t * p2[1]))

    def _closePath(self):
        if self.cur and len(self.cur) > 2:
            self.contours.append(np.array(self.cur, dtype=np.float64))
        self.cur = None

    _endPath = _closePath


def _raster(contours, w, h, S, to_px):
    """Non-zero-winding coverage of polygons on a w x h grid, S x S supersampled."""
    W, H = w * S, h * S
    acc = np.zeros((H, W + 1), np.int32)
    for c in contours:
        p = to_px(c) * S
        a, b = p, np.roll(p, -1, axis=0)
        x0, y0, x1, y1 = a[:, 0], a[:, 1], b[:, 0], b[:, 1]
        for e in range(len(p)):
            if y0[e] == y1[e]:
                continue
            d = 1 if y1[e] > y0[e] else -1
            lo, hi = min(y0[e], y1[e]), max(y0[e], y1[e])
            r0, r1 = max(0, math.ceil(lo - 0.5)), min(H - 1, math.ceil(hi - 0.5) - 1)
            if r1 < r0:
                continue
            ys = np.arange(r0, r1 + 1) + 0.5
            xs = x0[e] + (ys - y0[e]) * (x1[e] - x0[e]) / (y1[e] - y0[e])
            cols = np.clip(np.ceil(xs - 0.5).astype(np.int64), 0, W)
            np.add.at(acc, (np.arange(r0, r1 + 1), cols), d)
    inside = np.cumsum(acc[:, :W], axis=1) != 0
    return inside.reshape(h, S, w, S).mean(axis=(1, 3)).astype(np.float32)


class Font:
    """Anybody as tensors: atlas[level] (C, 9, 9, h, w), advances (C, 9, 9) in em."""

    def __init__(self, path, chars, device="cpu"):
        self.tt = TTFont(path)
        self.upem = self.tt["head"].unitsPerEm
        cmap = self.tt.getBestCmap()
        self.chars = [c for c in dict.fromkeys(chars) if ord(c) in cmap]
        if " " not in self.chars:
            self.chars.append(" ")
        self.index = {c: i for i, c in enumerate(self.chars)}
        self.names = [cmap[ord(c)] for c in self.chars]
        self.device = device
        self.xh = self.tt["OS/2"].sxHeight / self.upem
        C = len(self.chars)
        bx0, bx1, by0, by1 = BOX
        w, h = math.ceil((bx1 - bx0) * PX_EM), math.ceil((by1 - by0) * PX_EM)
        atlas = np.zeros((C, 9, 9, h, w), np.float32)
        adv = np.zeros((C, 9, 9), np.float32)
        U = self.upem
        to_px = lambda c: np.stack([(c[:, 0] / U - bx0) * PX_EM, (by1 - c[:, 1] / U) * PX_EM], 1)
        for i, wg in enumerate(WGHT):
            for j, wd in enumerate(WDTH):
                gs = self.tt.getGlyphSet(location={"wght": float(wg), "wdth": float(wd)})
                for ci, name in enumerate(self.names):
                    g = gs[name]
                    adv[ci, i, j] = g.width / U
                    pen = _PolyPen(gs)
                    g.draw(pen)
                    if pen.contours:
                        atlas[ci, i, j] = _raster(pen.contours, w, h, 4, to_px)
        self.adv = torch.tensor(adv, device=device)
        self.atlas = [torch.tensor(atlas, device=device, dtype=torch.float16)]
        for _ in range(1, LEVELS):  # mip levels: halve by averaging
            a = self.atlas[-1].float()
            C_, A, B, hh, ww = a.shape
            a = F.avg_pool2d(F.pad(a.reshape(-1, 1, hh, ww), (0, ww % 2, 0, hh % 2)), 2)
            self.atlas.append(a.reshape(C_, A, B, a.shape[-2], a.shape[-1]).to(torch.float16))
        # ink per letter (em^2) at every atlas sample, for tone heuristics
        self.ink = torch.tensor(atlas.sum(axis=(3, 4)) / PX_EM**2, device=device)
        self._outlines = {}

    # bilinear position on the 9 x 9 axis grid
    @staticmethod
    def _grid(wght01, wdth01):
        fi, fj = wght01.clamp(0, 1) * 8, wdth01.clamp(0, 1) * 8
        i0, j0 = fi.floor().clamp(max=7).long(), fj.floor().clamp(max=7).long()
        return i0, j0, fi - i0, fj - j0

    def advance(self, ci, wght01, wdth01):
        """Advance in em for letters ci at axis positions 0..1 (tensors)."""
        i0, j0, ti, tj = self._grid(wght01, wdth01)
        A = self.adv
        a = A[ci, i0, j0] * (1 - ti) + A[ci, i0 + 1, j0] * ti
        b = A[ci, i0, j0 + 1] * (1 - ti) + A[ci, i0 + 1, j0 + 1] * ti
        return a * (1 - tj) + b * tj

    def advance_np(self, ci, wg, wd):
        """advance() for small numpy arrays (the typesetter's inner loop)."""
        if not hasattr(self, "_adv_np"):
            self._adv_np = self.adv.cpu().numpy()
        fi, fj = np.clip(wg, 0, 1) * 8, np.clip(wd, 0, 1) * 8
        i0, j0 = np.minimum(fi.astype(int), 7), np.minimum(fj.astype(int), 7)
        ti, tj = fi - i0, fj - j0
        A = self._adv_np
        a = A[ci, i0, j0] * (1 - ti) + A[ci, i0 + 1, j0] * ti
        b = A[ci, i0, j0 + 1] * (1 - ti) + A[ci, i0 + 1, j0 + 1] * ti
        return a * (1 - tj) + b * tj

    def masks(self, level, ci, wght01, wdth01):
        """(N, 1, h, w) bitmaps blended between the four nearest axis samples."""
        i0, j0, ti, tj = self._grid(wght01, wdth01)
        A = self.atlas[level]
        ti, tj = ti[:, None, None], tj[:, None, None]
        m = (A[ci, i0, j0].float() * (1 - ti) * (1 - tj) + A[ci, i0 + 1, j0].float() * ti * (1 - tj)
             + A[ci, i0, j0 + 1].float() * (1 - ti) * tj + A[ci, i0 + 1, j0 + 1].float() * ti * tj)
        return m[:, None]

    def outline(self, ch, wght, wdth):
        """Exact contours (font units) at an axis location, cached on a fine grid."""
        key = (ch, round(wght, 1), round(wdth, 2))
        if key not in self._outlines:
            gs = self.tt.getGlyphSet(location={"wght": key[1], "wdth": key[2]})
            pen = _PolyPen(gs)
            gs[self.names[self.index[ch]]].draw(pen)
            self._outlines[key] = pen.contours
        return self._outlines[key]


def axes(wght01, wdth01):
    """0..1 axis positions -> real axis values."""
    return 100 + 800 * wght01, 50 + 100 * wdth01


# ---------------------------------------------------------------- layouts

@dataclass
class Layout:
    H: int
    W: int
    # per letter
    ci: torch.Tensor = None  # char index
    x: torch.Tensor = None  # baseline origin, canvas px
    y: torch.Tensor = None
    s: torch.Tensor = None  # em in canvas px
    rot: torch.Tensor = None  # 0, 1 (+90: reads downwards), -1 (-90: reads upwards)
    wght: torch.Tensor = None  # 0..1
    wdth: torch.Tensor = None  # 0..1
    word: torch.Tensor = None  # index into words
    words: list = dfield(default_factory=list)  # dicts: item, text, n letters, ...
    stats: dict = dfield(default_factory=dict)

    @staticmethod
    def cat(H, W, parts, words):
        if not parts:
            z = torch.zeros(0)
            return Layout(H, W, z.long(), z, z, z, z.long(), z, z, z.long(), words)
        k = {key: torch.cat([p[key] for p in parts]) for key in parts[0]}
        return Layout(H, W, k["ci"], k["x"], k["y"], k["s"], k["rot"], k["wght"], k["wdth"], k["word"], words)


def render(font: Font, L: Layout, H=None, W=None, scale=1.0, wght=None, wdth=None):
    """Ink image (H, W) of a layout, drawn at `scale` x its own resolution.
    wght / wdth may be passed separately (e.g. requiring grad) to override L's."""
    H = H or round(L.H * scale)
    W = W or round(L.W * scale)
    dev = font.device
    canvas = torch.zeros(H * W, device=dev)
    if L.ci is None or len(L.ci) == 0:
        return canvas.view(H, W)
    wg = L.wght if wght is None else wght
    wd = L.wdth if wdth is None else wdth
    s = L.s * scale
    ox, oy = L.x * scale, L.y * scale
    bx0, bx1, by0, by1 = BOX
    # patch size on the canvas, rounded up so similar letters share a batch
    pw = torch.where(L.rot == 0, s * (bx1 - bx0), s * (by1 - by0))
    ph = torch.where(L.rot == 0, s * (by1 - by0), s * (bx1 - bx0))
    PW = (torch.ceil(pw / 4) * 4 + 4).long()
    PH = (torch.ceil(ph / 4) * 4 + 4).long()
    level = torch.clamp(torch.floor(torch.log2(PX_EM / s.clamp(min=1e-3))), 0, LEVELS - 1).long()
    # canvas position of the patch's top-left corner
    left = torch.where(L.rot == 0, ox + s * bx0, torch.where(L.rot == 1, ox + s * by0, ox - s * by1)).floor() - 1
    top = torch.where(L.rot == 0, oy - s * by1, torch.where(L.rot == 1, oy + s * bx0, oy - s * bx1)).floor() - 1
    key = (level * 100_000_000 + PW * 10_000 + PH).cpu().numpy()
    for k in np.unique(key):
        idx = torch.from_numpy(np.nonzero(key == k)[0]).to(dev)
        lv, pw_, ph_ = int(k // 100_000_000), int(k // 10_000 % 10_000), int(k % 10_000)
        n = len(idx)
        m = font.masks(lv, L.ci[idx], wg[idx], wd[idx])  # (n,1,h,w)
        hA, wA = m.shape[-2:]
        pxem = PX_EM / 2**lv
        u = left[idx, None, None] + torch.arange(pw_, device=dev)[None, None, :] + 0.5  # (n,1,pw)
        v = top[idx, None, None] + torch.arange(ph_, device=dev)[None, :, None] + 0.5  # (n,ph,1)
        r, si, X, Y = L.rot[idx, None, None], s[idx, None, None], ox[idx, None, None], oy[idx, None, None]
        lx = torch.where(r == 0, (u - X) / si, torch.where(r == 1, (v - Y) / si, (Y - v) / si))
        ly = torch.where(r == 0, (Y - v) / si, torch.where(r == 1, (u - X) / si, (X - u) / si))
        lx, ly = torch.broadcast_tensors(lx, ly)
        gx = ((lx - bx0) * pxem) / wA * 2 - 1
        gy = ((by1 - ly) * pxem) / hA * 2 - 1
        val = F.grid_sample(m, torch.stack([gx, gy], -1), mode="bilinear", padding_mode="zeros", align_corners=False)[:, 0]
        cu = (left[idx, None, None] + torch.arange(pw_, device=dev)[None, None, :]).long().expand(n, ph_, pw_)
        cv = (top[idx, None, None] + torch.arange(ph_, device=dev)[None, :, None]).long().expand(n, ph_, pw_)
        ok = (cu >= 0) & (cu < W) & (cv >= 0) & (cv < H)
        canvas = canvas.index_add(0, (cv * W + cu)[ok], val[ok])
    return canvas.view(H, W).clamp(max=1.0)


# ---------------------------------------------------------------- judge

def _gauss(sigma, device):
    r = max(1, math.ceil(3 * sigma))
    x = torch.arange(-r, r + 1, device=device, dtype=torch.float32)
    k = torch.exp(-x * x / (2 * sigma * sigma))
    return k / k.sum()


def blur(img, sigma):
    """Gaussian blur with paper (0) beyond the edge."""
    k = _gauss(sigma, img.device)
    r = (len(k) - 1) // 2
    x = img[None, None]
    x = F.conv2d(F.pad(x, (r, r, 0, 0)), k.view(1, 1, 1, -1))
    x = F.conv2d(F.pad(x, (0, 0, r, r)), k.view(1, 1, -1, 1))
    return x[0, 0]


def judge(ink, target, sigmas=(1, 2, 4, 8, 16, 32), weights=None):
    """Normalised likeness per blur radius (Pearson correlation of the two blurred images,
    so a lower maximum or a different average costs nothing) and their weighted mean.
    The smallest radii weigh most. ink and target: (H, W) in ink space."""
    if weights is None:
        weights = [1 / math.sqrt(s) for s in sigmas]
    rs = []
    for s in sigmas:
        a, b = blur(ink, s).flatten(), blur(target, s).flatten()
        a, b = a - a.mean(), b - b.mean()
        rs.append((a * b).sum() / (a.norm() * b.norm() + 1e-8))
    r = torch.stack(rs)
    w = torch.tensor(weights, device=r.device, dtype=r.dtype)
    return (r * w).sum() / w.sum(), r


# ---------------------------------------------------------------- items and targets

@dataclass
class Item:
    text: str
    size: float  # target em, as a share of the canvas height
    margin: float = 0.25  # size may deviate by this share either way
    share: float = 0.0  # target share of all placed words
    min_count: int = 0  # floor (e.g. 1 for featured items)
    featured: bool = False

    def size_range(self, H):
        return self.size * H * (1 - self.margin), self.size * H * (1 + self.margin)


def em_for_lines(lines):
    """The em (share of height) whose rows would fit `lines` times into the height."""
    return 1 / (lines * LEAD * 0.593)  # 0.593 = Anybody's x-height in em


def share_bounds(p, N, z=1.96):
    """Allowed count range for share p among N words (normal approx. of the binomial)."""
    sd = math.sqrt(max(N * p * (1 - p), 1e-9))
    return max(0, math.floor(N * p - z * sd)), math.ceil(N * p + z * sd)


def target_from_image(img, H, polarity="dark-on-light"):
    """PIL image -> (H, W) target in ink space (perceived darkness, 1-99 % stretched).
    With light ink on dark paper the letters carry the light, so brightness is ink."""
    W = round(H * img.width / img.height)
    a = np.asarray(img.convert("RGB").resize((W, H)), np.float32) / 255
    lin = np.where(a <= 0.04045, a / 12.92, ((a + 0.055) / 1.055) ** 2.4)
    Y = 0.2126 * lin[..., 0] + 0.7152 * lin[..., 1] + 0.0722 * lin[..., 2]
    Ls = np.where(Y > 0.008856, 116 * np.cbrt(Y) - 16, 903.3 * Y) / 100
    d = 1 - Ls
    lo, hi = np.percentile(d, 1), np.percentile(d, 99)
    d = np.clip((d - lo) / max(hi - lo, 1e-3), 0, 1)
    if polarity == "light-on-dark":
        d = 1 - d
    return torch.tensor(d, dtype=torch.float32)


# ---------------------------------------------------------------- the design field

@dataclass
class Field:
    """What the generator decides, as maps over the canvas (all (H, W) or (k, H, W) tensors):
    size: em in canvas px; rot: logits for 0 / +90 / -90; case: logits for typed / UPPER / lower;
    wght, wdth: 0..1. Anchors: optional explicit (item index -> (x, y)) wishes."""
    size: torch.Tensor
    rot: torch.Tensor
    case: torch.Tensor
    wght: torch.Tensor
    wdth: torch.Tensor
    anchors: dict = dfield(default_factory=dict)


def _variant(text, k):
    return text if k == 0 else text.upper() if k == 1 else text.lower()


def _sample(field_map, x, y):
    H, W = field_map.shape[-2:]
    xi, yi = int(min(W - 1, max(0, x))), int(min(H - 1, max(0, y)))
    return field_map[..., yi, xi]


# ---------------------------------------------------------------- typesetter

def _grow(mask, radius):
    """A bitmap grown by a disc of `radius` px (padded by ceil(radius) on every side)."""
    r = math.ceil(radius + 0.5)
    m = F.pad(mask[None, None].float(), (r, r, r, r))
    if r == 0:
        return m[0, 0]
    t = torch.arange(-r, r + 1, device=mask.device, dtype=torch.float32)
    # pixel centres within radius + half a pixel: a mask pixel's ink can reach its edge
    disc = ((t[:, None] ** 2 + t[None, :] ** 2) <= (radius + 0.5) ** 2).float()
    return (F.conv2d(m, disc[None, None], padding=r)[0, 0] > 0.5).float()

def xcorr(a, k):
    """Sum of a * k for every placement of k fully inside a ('valid'), via FFT:
    (Ha - kh + 1, Wa - kw + 1)."""
    Ha, Wa = a.shape
    kh, kw = k.shape
    A = torch.fft.rfft2(a, s=(Ha, Wa))
    K = torch.fft.rfft2(torch.flip(k, (0, 1)), s=(Ha, Wa))
    return torch.fft.irfft2(A * K, s=(Ha, Wa))[kh - 1:Ha, kw - 1:Wa]


@dataclass
class Rules:
    clearance: float = 0.1  # gap between words (ink to ink, the same in every direction), in em
    min_clear_px: float = 1.0
    counters: bool = False  # may words sit inside the closed counters of others?
    z: float = 1.96  # strictness of the share margin (1.96 = 95 %)
    sample: bool = True  # sample turn / case from the field (True) or take the most likely
    snug: float = 1.0  # prefer spots where a word touches its neighbours (0 = nearest free spot)
    reach: float = 3.0  # how far (in em) a filler word may move from where the field put it
    order: str = "scan"  # fill in reading order ("scan") or at random points ("random")


class Typesetter:
    """Turns a Field into a Layout. The rules are part of the format, not of the reward:
    nothing that breaks them can come out."""

    def __init__(self, font: Font, H, W, items, rules: Rules = None, seed=0):
        self.font, self.H, self.W, self.items = font, H, W, items
        self.rules = rules or Rules()
        self.gen = torch.Generator().manual_seed(seed)
        self.dev = font.device
        self.space = font.index[" "]

    # -- one word as letters (no position yet): advances from its weights and widths
    def _letters(self, text, s, rot, nf, px, py, narrow=False):
        """Letters of a word centred on (px, py): each takes weight and width from the
        field where it ends up (two passes, since that depends on the advances)."""
        ci = np.array([self.font.index[c] for c in text if c in self.font.index], np.int64)
        H, W = self.H, self.W
        wg = np.full(len(ci), _sample(nf.wght, px, py), np.float32)
        wd = np.full(len(ci), _sample(nf.wdth, px, py), np.float32)
        for _ in range(2):
            adv = self.font.advance_np(ci, wg, wd) * s
            mid = np.cumsum(adv) - adv / 2 - adv.sum() / 2
            xs = px + (mid if rot == 0 else 0 * mid)
            ys = py + (0 * mid if rot == 0 else mid if rot == 1 else -mid)
            xi, yi = np.clip(xs.astype(int), 0, W - 1), np.clip(ys.astype(int), 0, H - 1)
            wg, wd = nf.wght[yi, xi].astype(np.float32), nf.wdth[yi, xi].astype(np.float32)
        if narrow:  # last resort for a required item: the narrowest the letters can be
            wd = np.zeros_like(wd)
        adv = self.font.advance_np(ci, wg, wd) * s
        t = lambda a: torch.from_numpy(np.ascontiguousarray(a)).to(self.dev)
        return t(ci), t(wg), t(wd), t(adv.astype(np.float32))

    def _place_word(self, ci, wg, wd, adv, s, rot, x0, y0):
        """Letters of a word whose reading start (baseline) is at x0, y0."""
        off = torch.cumsum(adv, 0) - adv
        if rot == 0:
            x, y = x0 + off, torch.full_like(off, y0)
        elif rot == 1:
            x, y = torch.full_like(off, x0), y0 + off
        else:
            x, y = torch.full_like(off, x0), y0 - off
        n = len(ci)
        return dict(ci=ci, x=x, y=y, s=torch.full((n,), float(s), device=self.dev),
                    rot=torch.full((n,), rot, device=self.dev, dtype=torch.long), wght=wg, wdth=wd)

    def _word_mask(self, letters):
        """Bitmap of a word on its own little canvas, plus where that canvas sits."""
        x0 = float(torch.min(letters["x"] - letters["s"] * 1.8))
        y0 = float(torch.min(letters["y"] - letters["s"] * 1.8))
        x1 = float(torch.max(letters["x"] + letters["s"] * 1.8))
        y1 = float(torch.max(letters["y"] + letters["s"] * 1.8))
        ox, oy = math.floor(x0), math.floor(y0)
        w, h = math.ceil(x1) - ox, math.ceil(y1) - oy
        L = Layout(h, w, letters["ci"], letters["x"] - ox, letters["y"] - oy, letters["s"], letters["rot"],
                   letters["wght"], letters["wdth"], torch.zeros_like(letters["ci"]))
        ink = render(self.font, L) > 0.02
        if not ink.any():
            return None
        rows, cols = torch.nonzero(ink.any(1)).flatten(), torch.nonzero(ink.any(0)).flatten()
        r0, r1, c0, c1 = int(rows[0]), int(rows[-1]) + 1, int(cols[0]), int(cols[-1]) + 1
        return ink[r0:r1, c0:c1], ox + c0, oy + r0

    def _solid(self, mask):
        """The word as the occupancy sees it: counters filled unless words may go there."""
        if self.rules.counters:
            return mask
        from scipy.ndimage import binary_fill_holes
        return torch.from_numpy(binary_fill_holes(mask.cpu().numpy())).to(mask.device)

    def _try(self, occ, mask, mx, my, s, reach, snug=True):
        """Nearest free position for `mask` (wished top-left mx, my), searching `reach` px
        around it, or the whole canvas (reach None). Clearance is kept by growing the mask."""
        # the same gap in every direction: the word grown by a disc, measured ink to ink
        cr = max(self.rules.min_clear_px, self.rules.clearance * s)
        r = math.ceil(cr + 0.5)
        k = _grow(mask, cr)
        kx, ky = mx - r, my - r  # where the grown mask's top-left is wished
        kh, kw = k.shape
        H, W = self.H, self.W
        if kh > H or kw > W:
            return None
        if reach is None:
            X0, Y0, X1, Y1 = 0, 0, W - kw, H - kh
        else:
            R = int(reach)
            X0, Y0 = max(0, kx - R), max(0, ky - R)
            X1, Y1 = min(W - kw, kx + R), min(H - kh, ky + R)
        if X1 < X0 or Y1 < Y0:
            return None
        win = occ[Y0:Y1 + kh, X0:X1 + kw].float()
        hits = xcorr(win, k)
        free = torch.nonzero(hits < 0.5)
        if len(free) == 0:
            return None
        d = ((free[:, 1] + X0 - kx).float() ** 2 + (free[:, 0] + Y0 - ky).float() ** 2).sqrt()
        if snug and self.rules.snug > 0:
            # how much of a thin ring just outside the clearance touches ink or the canvas edge
            q = max(1, round(0.15 * s))
            ring = F.max_pool2d(F.pad(k[None, None], (q, q, q, q)), 2 * q + 1, 1, q)[0, 0]
            ring = ring - F.pad(k, (q, q, q, q))
            pad = torch.ones((win.shape[0] + 2 * q, win.shape[1] + 2 * q), device=win.device)
            ya, xa = Y0 - q, X0 - q  # padded window in canvas coords; outside the canvas counts as touching
            a0, b0 = max(0, ya), max(0, xa)
            a1, b1 = min(H, ya + pad.shape[0]), min(W, xa + pad.shape[1])
            pad[a0 - ya:a1 - ya, b0 - xa:b1 - xa] = occ[a0:a1, b0:b1].float()
            touch = xcorr(pad, ring) / ring.sum().clamp(min=1)
            score = self.rules.snug * touch[free[:, 0], free[:, 1]] - 0.5 * d / max(1.0, float(reach or max(H, W)))
            b = int(torch.argmax(score))
        else:
            b = int(torch.argmin(d))
        return int(free[b, 1]) + X0 + r, int(free[b, 0]) + Y0 + r

    def run(self, field: Field, max_fail_rounds=3, points_per_round=256, progress=None):
        font, H, W, dev, gen = self.font, self.H, self.W, self.dev, self.gen
        occ = torch.zeros((H, W), dtype=torch.bool, device=dev)
        parts, words = [], []
        counts = [0] * len(self.items)

        from types import SimpleNamespace
        nf = SimpleNamespace(**{k: getattr(field, k).detach().float().cpu().numpy() for k in ("size", "rot", "case", "wght", "wdth")})

        def put(item_i, text, s, rot, px, py, reach, snug=True, narrow=False):
            ci, wg, wd, adv = self._letters(text, s, rot, nf, px, py, narrow)
            if len(ci) == 0:
                return False
            length = float(adv.sum())
            x0 = px - (length / 2 if rot == 0 else 0)
            y0 = py + (0 if rot == 0 else -length / 2 if rot == 1 else length / 2)
            letters = self._place_word(ci, wg, wd, adv, s, rot, x0, y0)
            wm = self._word_mask(letters)
            if wm is None:
                return False
            mask, mx, my = wm
            solid = self._solid(mask)
            pos = self._try(occ, solid, mx, my, s, reach, snug)
            if pos is None:
                return False
            dx, dy = pos[0] - mx, pos[1] - my
            letters["x"] = letters["x"] + dx
            letters["y"] = letters["y"] + dy
            h, w = solid.shape
            occ[pos[1]:pos[1] + h, pos[0]:pos[0] + w] |= solid
            letters["word"] = torch.full((len(ci),), len(words), device=dev, dtype=torch.long)
            parts.append(letters)
            words.append(dict(item=item_i, text=text, s=s, rot=rot))
            counts[item_i] += 1
            return True

        def choose_variant(logits, x, y):
            z = _sample(logits, x, y).astype(np.float64)
            p = np.exp(z - z.max())
            p /= p.sum()
            if self.rules.sample:
                return int(min(len(p) - 1, np.searchsorted(np.cumsum(p), float(torch.rand(1, generator=gen)))))
            return int(np.argmax(p))

        # 1. featured items: biggest first, where the field asks for their size
        feats = sorted([i for i, it in enumerate(self.items) if it.featured], key=lambda i: -self.items[i].size)
        for i in feats:
            it = self.items[i]
            lo, hi = it.size_range(H)
            for _ in range(max(1, it.min_count)):
                if i in field.anchors and counts[i] == 0:
                    px, py = field.anchors[i]
                else:  # where the field's size is closest to this item's
                    err = (torch.log(field.size.clamp(min=1e-3)) - math.log((lo + hi) / 2)).abs()
                    err = err + 0.05 * torch.rand(err.shape, generator=gen).to(dev)
                    yx = torch.nonzero(err <= err.min() + 1e-6)[0]
                    py, px = float(yx[0]), float(yx[1])
                s = float(min(hi, max(lo, float(_sample(field.size, px, py)))))
                rot = choose_variant(nf.rot, px, py)
                text = _variant(it.text, choose_variant(nf.case, px, py))
                ok = put(i, text, s, (0, 1, -1)[rot], px, py, reach=None, snug=False)
                if not ok:  # smaller within the margin, then the other turns
                    for s2 in np.linspace(s, lo, 4)[1:]:
                        if any(put(i, text, float(s2), r, px, py, reach=None, snug=False) for r in (0, 1, -1)):
                            break
                    else:
                        any(put(i, text, float(lo), r, px, py, reach=None, snug=False, narrow=True) for r in (0, 1, -1))

        # 2. everything else: free points, biggest wished size first
        fillers = [i for i, it in enumerate(self.items) if it.share > 0]
        smin = min(self.items[i].size_range(H)[0] for i in fillers) if fillers else 4
        from scipy.ndimage import distance_transform_edt
        fails = 0
        dead = np.zeros((H, W), bool)  # spots that were tried and had no room
        dr = max(1, round(0.25 * smin))
        while fails < max_fail_rounds and fillers:
            # only live points with room around them: at least half an x-height of the smallest size
            room = distance_transform_edt(~occ.cpu().numpy())
            free = np.argwhere((room >= max(1.0, 0.3 * smin)) & ~dead)
            if len(free) == 0:
                break
            if self.rules.order == "scan":  # reading order: the topmost free points, left to right
                key = free[:, 0] + 0.5 * torch.rand(len(free), generator=gen).numpy() * max(1.0, smin)
                pick = free[np.argsort(key, kind="stable")[:points_per_round]]
                order = np.lexsort((pick[:, 1], pick[:, 0]))
            else:  # random points, biggest wished size first
                pick = free[torch.randint(len(free), (min(points_per_round, len(free)),), generator=gen).numpy()]
                order = np.argsort(-nf.size[pick[:, 0], pick[:, 1]])
            placed = 0
            for o in order.tolist():
                py, px = float(pick[o, 0]), float(pick[o, 1])
                if occ[int(py), int(px)]:
                    continue
                want = float(nf.size[int(py), int(px)])
                N = sum(counts) + 1
                # the item furthest below its share among those whose size margin allows `want`
                best, best_d = None, -1e9
                for i in fillers:
                    lo, hi = self.items[i].size_range(H)
                    fit = lo <= want <= hi
                    d = self.items[i].share * N - counts[i] - (0 if fit else 3)
                    if d > best_d:
                        best, best_d = i, d
                lo, hi = self.items[best].size_range(H)
                s = min(hi, max(lo, want))
                rot = (0, 1, -1)[choose_variant(nf.rot, px, py)]
                text = _variant(self.items[best].text, choose_variant(nf.case, px, py))
                if put(best, text, s, rot, px, py, reach=self.rules.reach * s):
                    placed += 1
                else:
                    d2 = max(dr, round(0.8 * s))  # nothing of this size fits around here
                    dead[max(0, int(py) - d2):int(py) + d2 + 1, max(0, int(px) - d2):int(px) + d2 + 1] = True
                    if progress and len(words) % 50 == 0:
                        progress(len(words))
            fails = fails + 1 if placed == 0 and self.rules.order != "scan" else 0
        L = Layout.cat(H, W, parts, words)
        L.stats = dict(words=len(words), letters=int(len(L.ci)), fill=float(occ.float().mean()), counts=counts)
        return L


# ---------------------------------------------------------------- feasibility

def check_feasible(font: Font, items, H, W):
    """Before anything runs: can every required item fit at all (smallest allowed size,
    narrowest letters, either way round)? Returns a list of problems (empty = fine)."""
    problems = []
    A = font.adv.cpu().numpy()
    for it in items:
        if it.min_count == 0 and not it.featured:
            continue
        lo, _ = it.size_range(H)
        ci = [font.index[c] for c in it.text if c in font.index]
        shortest = float(A[ci].min(axis=(1, 2)).sum()) * lo
        if shortest > 0.98 * max(H, W):
            problems.append(f"{it.text}: even at its smallest ({lo:.0f} px em) it is {shortest:.0f} px long, the canvas only {max(H, W)} px")
    return problems


# ---------------------------------------------------------------- validation

def validate(font: Font, L: Layout, items, rules: Rules = None, scale=2.0):
    """Re-checks the hard rules. Overlaps are tested on a render at `scale` x resolution:
    every pixel may carry ink of at most one word."""
    rules = rules or Rules()
    problems = []
    H, W = round(L.H * scale), round(L.W * scale)
    owner = torch.full((H * W,), -1, dtype=torch.long)
    for wi in range(len(L.words)):
        sel = L.word == wi
        sub = Layout(L.H, L.W, L.ci[sel], L.x[sel], L.y[sel], L.s[sel], L.rot[sel], L.wght[sel], L.wdth[sel], L.word[sel])
        ink = (render(font, sub, scale=scale) > 0.02).flatten().cpu()
        taken = owner[ink]
        if (taken >= 0).any():
            problems.append(f"word {wi} ({L.words[wi]['text']}) overlaps word {int(taken[taken >= 0][0])}")
        owner[ink] = wi
    N = len(L.words)
    counts = [0] * len(items)
    for w in L.words:
        counts[w["item"]] += 1
        lo, hi = items[w["item"]].size_range(L.H)
        if not (lo - 1e-3 <= w["s"] <= hi + 1e-3):
            problems.append(f"{w['text']}: size {w['s']:.1f} outside {lo:.1f}..{hi:.1f}")
    for i, it in enumerate(items):
        if counts[i] < it.min_count:
            problems.append(f"{it.text}: {counts[i]} < minimum {it.min_count}")
        if it.share > 0 and N > 0:
            a, b = share_bounds(it.share, N, rules.z)
            if not a <= counts[i] <= b:
                problems.append(f"{it.text}: {counts[i]} of {N} words, allowed {a}..{b}")
    return problems


# ---------------------------------------------------------------- export

def to_svg(font: Font, L: Layout, height_px=2000, margin_px=40, ink="#000", paper="#fff"):
    """One single path with the exact outlines."""
    k = (height_px - 2 * margin_px) / L.H
    Wt = L.W * k + 2 * margin_px
    out = []
    U = font.upem
    wg, wd = axes(L.wght, L.wdth)
    for j in range(len(L.ci)):
        ch = font.chars[int(L.ci[j])]
        if ch == " ":
            continue
        s, r, ox, oy = float(L.s[j]) / U, int(L.rot[j]), float(L.x[j]), float(L.y[j])
        for c in font.outline(ch, float(wg[j]), float(wd[j])):
            fx, fy = c[:, 0] * s, c[:, 1] * s
            if r == 0:
                X, Y = ox + fx, oy - fy
            elif r == 1:
                X, Y = ox + fy, oy + fx
            else:
                X, Y = ox - fy, oy - fx
            X, Y = margin_px + X * k, margin_px + Y * k
            out.append("M" + "L".join(f"{a:.2f},{b:.2f}" for a, b in zip(X, Y)) + "Z")
    return (f'<svg xmlns="http://www.w3.org/2000/svg" width="{Wt:.0f}" height="{height_px}" viewBox="0 0 {Wt:.2f} {height_px}">\n'
            f'<rect width="{Wt:.2f}" height="{height_px}" fill="{paper}"/>\n<path fill="{ink}" fill-rule="nonzero" d="{"".join(out)}"/>\n</svg>\n')


# ---------------------------------------------------------------- simple fields (baselines)

def tone_curve(font: Font, text):
    """Average ink share of a letter cell (advance x line pitch) along the condensing diagonal
    (wght 0->1 with wdth 0.5->0), sampled at 9 points: the darkest and lightest text can get."""
    idx = torch.tensor([font.index[c] for c in text if c in font.index and c != " "])
    t = torch.linspace(0, 1, 9)
    out = []
    for u in t:
        wg, wd = torch.full((len(idx),), float(u)), torch.full((len(idx),), 0.5 - 0.5 * float(u))
        i0, j0, ti, tj = Font._grid(wg, wd)
        ink = font.ink.cpu()[idx, i0, j0]  # nearest sample is plenty for a heuristic
        adv = font.advance(idx.to(font.device), wg.to(font.device), wd.to(font.device)).cpu()
        out.append(float(ink.sum() / (adv.sum() * LEAD * font.xh)))
    return t, torch.tensor(out)


def uniform_field(H, W, em_px, target=None, font=None, text="", device="cpu"):
    """Baseline: one size everywhere, horizontal, typed case, weight from the tone under it
    along the condensing diagonal."""
    size = torch.full((H, W), float(em_px), device=device)
    rot = torch.tensor([4.0, -4.0, -4.0], device=device)[:, None, None].expand(3, H, W).clone()
    case = torch.tensor([4.0, -4.0, -4.0], device=device)[:, None, None].expand(3, H, W).clone()
    if target is None:
        wg = torch.full((H, W), 0.5, device=device)
    else:
        t, c = tone_curve(font, text)
        lo, hi = float(c.min()), float(c.max())
        want = lo + (hi - lo) * target.to(device)
        wg = torch.from_numpy(np.interp(want.cpu().numpy(), c.numpy(), t.numpy())).float().to(device)
    wd = 0.5 - 0.5 * wg
    return Field(size, rot, case, wg, wd)


# ---------------------------------------------------------------- word lists

def parse_items(text, margin=0.25, filler_lines=110):
    """One item per line:  text ; size ; share
    size: in lines (an em that would fit this many rows into the height), optionally
          with its own margin, e.g. "8" or "8 ±15%"
    share: "3%" (share of all words) or "!" (featured: at least once, no share)
    Lines without size/share are filler (filler_lines tall) sharing the rest equally."""
    items, plain = [], []
    for raw in text.strip().splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        parts = [p.strip() for p in line.split(";")]
        if len(parts) == 1:
            plain.append(parts[0])
            continue
        name, size = parts[0], parts[1] if len(parts) > 1 else "110"
        m = margin
        if "±" in size:
            size, mm = size.split("±")
            m = float(mm.strip().rstrip("%")) / 100
        lines = float(size)
        share = parts[2] if len(parts) > 2 else ""
        if share == "!":
            items.append(Item(name, em_for_lines(lines), m, 0.0, 1, True))
        else:
            items.append(Item(name, em_for_lines(lines), m, float(share.rstrip("%") or 0) / 100))
    if plain:
        rest = max(0.0, 1 - sum(it.share for it in items))
        for name in plain:
            items.append(Item(name, em_for_lines(filler_lines), margin, rest / len(plain)))
    return items


def chars_of(items):
    return set("".join(it.text + it.text.upper() + it.text.lower() for it in items)) | {" "}


# ---------------------------------------------------------------- fields from parameters

class FieldSpec:
    """A field as one flat parameter vector: coarse maps (g x g) for size, turn and case,
    fine maps (G x G) for weight and width. Size runs between smin and smax (em px) on a
    log scale; everything is upsampled smoothly to the canvas."""

    def __init__(self, H, W, smin, smax, g=12, G=48):
        self.H, self.W, self.smin, self.smax, self.g, self.G = H, W, smin, smax, g, G
        self.shapes = [("size", (1, g, g)), ("rot", (3, g, g)), ("case", (3, g, g)), ("wght", (1, G, G)), ("wdth", (1, G, G))]
        self.n = sum(int(np.prod(s)) for _, s in self.shapes)

    def split(self, v):
        out, i = {}, 0
        for name, shp in self.shapes:
            k = int(np.prod(shp))
            out[name] = v[..., i:i + k].reshape(*v.shape[:-1], *shp)
            i += k
        return out

    def field(self, v):
        p = self.split(v)
        up = lambda t: F.interpolate(t[None], size=(self.H, self.W), mode="bilinear", align_corners=False)[0]
        ls = math.log(self.smin) + (math.log(self.smax) - math.log(self.smin)) * torch.sigmoid(up(p["size"])[0])
        return Field(size=torch.exp(ls), rot=up(p["rot"]), case=up(p["case"]),
                     wght=torch.sigmoid(up(p["wght"])[0]), wdth=torch.sigmoid(up(p["wdth"])[0]))


def detail_field(target, items, H, W, tol=0.04, font=None):
    """Baseline: big text only where the image is smooth at its scale, weights from tone."""
    sizes = sorted({it.size * H for it in items if it.share > 0})
    smin, smax = min(it.size_range(H)[0] for it in items if it.share > 0), max(it.size_range(H)[1] for it in items if it.share > 0)
    size = torch.full((H, W), float(smin), device=target.device)
    for s in np.geomspace(smin, max(smax, smin * 3), 6):
        k = max(1, int(0.3 * s))
        m = F.avg_pool2d(target[None, None], 2 * k + 1, 1, k, count_include_pad=False)[0, 0]
        m2 = F.avg_pool2d((target**2)[None, None], 2 * k + 1, 1, k, count_include_pad=False)[0, 0]
        smooth = (m2 - m * m) < (tol**2) * smin / s
        size = torch.where(smooth, torch.full_like(size, float(s)), size)
    base = uniform_field(H, W, smin, target=target, font=font, text="".join(chars_of(items)), device=target.device)
    base.size = size
    return base


def log_result(path, name, score, per, layout, extra=None):
    """Appends one line of JSON, so runs of different notebooks can be compared."""
    import json
    import time
    rec = dict(time=time.strftime("%Y-%m-%d %H:%M"), name=name, score=float(score), per_radius=[float(v) for v in per],
               words=layout.stats.get("words"), letters=layout.stats.get("letters"), fill=layout.stats.get("fill"), **(extra or {}))
    with open(path, "a", encoding="utf-8") as f:
        f.write(json.dumps(rec) + "\n")
    return rec
