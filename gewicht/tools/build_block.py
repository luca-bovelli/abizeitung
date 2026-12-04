# Derive "Gewicht Block" from Google Sans Flex: wght 1..800 follows GSF (wght 1->1000 with wdth 100->25),
# 800..1000 morphs every glyph to the rectangle of its advance box (counters collapse).
import sys, math
from fontTools.ttLib import TTFont
from fontTools.varLib import instancer
from fontTools.designspaceLib import DesignSpaceDocument, AxisDescriptor, SourceDescriptor
from fontTools import varLib, subset

SRC = sys.argv[1]; OUT = sys.argv[2]
HEAVY_AT = 800
TS = [i / 10 for i in range(11)]

def prep(font):
    # decompose composites so every master is a plain outline
    glyf = font['glyf']
    for name in font.getGlyphOrder():
        g = glyf[name]
        if g.isComposite():
            coords, endPts, flags = g.getCoordinates(glyf)
            g.coordinates, g.endPtsOfContours, g.flags = coords, list(endPts), flags
            g.numberOfContours = len(endPts); del g.components
            g.program = None
            from fontTools.ttLib.tables import ttProgram
            g.program = ttProgram.Program(); g.program.fromBytecode(b"")
    return font

def instance(t):
    f = TTFont(SRC)
    loc = {'wght': 1 + 999 * t, 'wdth': 100 - 75 * t, 'opsz': 144, 'ROND': 0, 'slnt': 0}
    loc = {k: v for k, v in loc.items() if k in [a.axisTag for a in f['fvar'].axes]}
    return prep(instancer.instantiateVariableFont(f, loc))

def contours(g):
    out, s = [], 0
    for e in g.endPtsOfContours:
        out.append(list(range(s, e + 1))); s = e + 1
    return out

def area(pts):
    return 0.5 * sum(pts[i][0] * pts[i - 1][1] - pts[i - 1][0] * pts[i][1] for i in range(len(pts)))

def blockify(font, metrics):
    glyf, hmtx = font['glyf'], font['hmtx']
    xh, asc, desc, cap = metrics
    def snap_top(y):
        return min((xh, cap, asc), key=lambda v: abs(v - y)) if y > xh * 0.6 else y
    def snap_bot(y):
        return 0 if y > desc * 0.5 else desc
    for name in font.getGlyphOrder():
        g = glyf[name]
        if g.numberOfContours <= 0: continue
        adv = hmtx[name][0]
        coords = g.coordinates
        ys = [p[1] for p in coords]
        x0, x1 = 0, adv
        y0, y1 = snap_bot(min(ys)), snap_top(max(ys))
        if x1 - x0 < 1 or y1 - y0 < 1: continue
        cs = contours(g)
        areas = [area([coords[i] for i in c]) for c in cs]
        outer_sign = math.copysign(1, areas[max(range(len(cs)), key=lambda i: abs(areas[i]))])
        new = list(coords)
        for c, a in zip(cs, areas):
            pts = [coords[i] for i in c]
            n = len(c)
            if math.copysign(1, a) != outer_sign:             # counter: collapse to its centre
                cx = sum(p[0] for p in pts) / n; cy = sum(p[1] for p in pts) / n
                for i in c: new[i] = (round(cx), round(cy))
                continue
            # 'area' is minus the usual shoelace, so a > 0 means clockwise (y up)
            cw = a > 0
            corners = [(x0, y0), (x0, y1), (x1, y1), (x1, y0)]          # clockwise: BL TL TR BR
            bx0, by0 = min(p[0] for p in pts), min(p[1] for p in pts)
            bx1, by1 = max(p[0] for p in pts), max(p[1] for p in pts)
            ref = [(bx0, by0), (bx0, by1), (bx1, by1), (bx1, by0)]
            if not cw: corners, ref = corners[::-1], ref[::-1]
            on = [k for k, i in enumerate(c) if g.flags[i] & 1] or list(range(n))
            d = lambda k, j: (pts[k][0] - ref[j][0]) ** 2 + (pts[k][1] - ref[j][1]) ** 2
            # pick 4 anchors in cyclic contour order minimising distance to the corners
            best = None
            for s0 in on:
                order = sorted(on, key=lambda k: (k - s0) % n)
                # DP over order for anchors 1..3
                INF = float('inf')
                dp = [[INF] * len(order) for _ in range(4)]; bk = [[-1] * len(order) for _ in range(4)]
                dp[0][0] = d(s0, 0)
                for j in range(1, 4):
                    run, arg = INF, -1
                    for m in range(1, len(order)):
                        if dp[j - 1][m - 1] < run: run, arg = dp[j - 1][m - 1], m - 1
                        if run < INF: dp[j][m] = run + d(order[m], j); bk[j][m] = arg
                m = min(range(len(order)), key=lambda m: dp[3][m])
                if dp[3][m] == INF: continue
                if best is None or dp[3][m] < best[0]:
                    idx = [order[m]]; mm = m
                    for j in (3, 2, 1):
                        mm = bk[j][mm]; idx.append(order[mm])
                    best = (dp[3][m], idx[::-1])
            if best is None:
                anchors = [0, n // 4, n // 2, 3 * n // 4]
            else:
                anchors = best[1]
            for j in range(4):
                a0, a1 = anchors[j], anchors[(j + 1) % 4]
                seg = [(a0 + t) % n for t in range(((a1 - a0) % n) + 1)]
                L = [0.0]
                for t in range(1, len(seg)):
                    p, q = pts[seg[t - 1]], pts[seg[t]]
                    L.append(L[-1] + math.hypot(q[0] - p[0], q[1] - p[1]))
                tot = L[-1] or 1
                (ax, ay), (bx, by) = corners[j], corners[(j + 1) % 4]
                for t, k in enumerate(seg):
                    u = L[t] / tot
                    new[c[k]] = (round(ax + (bx - ax) * u), round(ay + (by - ay) * u))
        from fontTools.ttLib.tables._g_l_y_f import GlyphCoordinates
        g.coordinates = GlyphCoordinates(new)
        g.recalcBounds(glyf)
        hmtx[name] = (adv, g.xMin)

masters = []
for t in TS:
    f = instance(t); masters.append(f)
heavy = masters[-1]
def ext(f, ch):
    g = f['glyf'][f.getBestCmap()[ord(ch)]]; g.recalcBounds(f['glyf']); return g
metrics = (ext(heavy, 'x').yMax, ext(heavy, 'l').yMax, ext(heavy, 'p').yMin, ext(heavy, 'H').yMax)
block = instance(1.0); blockify(block, metrics)

ds = DesignSpaceDocument()
ax = AxisDescriptor(); ax.tag = 'wght'; ax.name = 'Weight'; ax.minimum = 1; ax.default = 1; ax.maximum = 1000
ds.addAxis(ax)
import os
os.makedirs('masters', exist_ok=True)
for i, (t, f) in enumerate(list(zip(TS, masters)) + [(None, block)]):
    for tag in ('fvar', 'gvar', 'HVAR', 'MVAR', 'avar', 'STAT', 'cvar'):
        if tag in f: del f[tag]
    p = f'masters/m{i}.ttf'; f.save(p)
    s = SourceDescriptor(); s.path = p
    s.location = {'Weight': HEAVY_AT if t is None and False else (1000 if t is None else 1 + (HEAVY_AT - 1) * t)}
    ds.addSource(s)
ds.sources[0].copyInfo = True
vf, _, _ = varLib.build(ds, exclude=['STAT'])
# rename (OFL: modified versions must not use the original name)
for rec in vf['name'].names:
    if rec.nameID in (1, 3, 4, 6, 16, 17, 21, 22):
        s = rec.toUnicode()
        s = s.replace('Google Sans Flex', 'Gewicht Block').replace('GoogleSansFlex', 'GewichtBlock')
        rec.string = s
vf.save(OUT)
print('saved', OUT, metrics)
