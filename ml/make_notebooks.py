"""Builds the Colab notebooks from shared cells, so every approach starts the same way.
Run: python make_notebooks.py   (writes 01_baselines.ipynb, 02_field_search.ipynb, 03_field_model.ipynb)
With --run NAME it instead executes that notebook's code here (dry run, tiny settings)."""
import os
import sys
from pathlib import Path

import nbformat as nbf

HERE = Path(__file__).parent
md = nbf.v4.new_markdown_cell
code = nbf.v4.new_code_cell

SETUP = r'''# Setup: fetch the shared code (wolke_core.py) and use the GPU if there is one.
import os, sys, subprocess, importlib
IN_COLAB = "google.colab" in sys.modules
if IN_COLAB:
    subprocess.run("pip -q install -U fonttools", shell=True)
    if not os.path.exists("abizeitung"):
        subprocess.run(["git", "clone", "-q", "--depth", "1", "https://github.com/luca-bovelli/abizeitung.git"], check=True)
    else:
        subprocess.run(["git", "-C", "abizeitung", "pull", "-q"], check=True)
    sys.path.insert(0, "abizeitung/ml")
    FONT = "abizeitung/gewicht/fonts/anybody.ttf"
else:  # running locally from the repo
    sys.path.insert(0, os.environ.get("WOLKE_ML", "."))
    FONT = os.environ.get("WOLKE_FONT", "../gewicht/fonts/anybody.ttf")
import numpy as np, torch, matplotlib.pyplot as plt, time, json
from PIL import Image
import wolke_core as wc
importlib.reload(wc)
device = "cuda" if torch.cuda.is_available() else "cpu"
print("device:", device, torch.cuda.get_device_name(0) if device == "cuda" else "")
OUT = "/content/wolke_runs" if IN_COLAB else os.environ.get("WOLKE_OUT", "wolke_runs")
os.makedirs(OUT, exist_ok=True)
RESULTS = os.path.join(OUT, "results.jsonl")  # every notebook appends its scores here'''

DRIVE = r'''# Optional: keep results in Google Drive so they survive the session (and can be compared later).
USE_DRIVE = False
if IN_COLAB and USE_DRIVE:
    from google.colab import drive
    drive.mount("/content/drive")
    OUT = "/content/drive/MyDrive/wolke_runs"; os.makedirs(OUT, exist_ok=True)
    RESULTS = os.path.join(OUT, "results.jsonl")'''

PHOTO = r'''# The photo: upload it (Colab) or point WOLKE_PHOTO at a file.
if IN_COLAB:
    from google.colab import files
    up = files.upload()
    photo = Image.open(next(iter(up)))
else:
    photo = Image.open(os.environ["WOLKE_PHOTO"])
photo = photo.convert("RGB")
plt.imshow(photo); plt.axis("off"); plt.show()'''

WORDS = r'''# The words. One item per line:   text ; size in lines (± margin) ; share
#   "!" as share = featured: appears at least once, no share.
#   A line with just a name = filler (110 lines tall, the rest of the shares split equally).
# Paste your names below the featured items.
WORDS = """
Abizeitbetrug ; 7 ±15% ; !
Qstall ; 9 ±15% ; !
Big D King ; 10 ±15% ; !
Larp ; 12 ±15% ; !
Königsdisziplin ; 14 ±15% ; !
Tokenmaxxing ; 15 ±15% ; !
Ski Bus ; 16 ±15% ; !
lorem
ipsum dolor
sit amet
consectetur
adipiscing elit
"""
FILLER_LINES = int(os.environ.get("WOLKE_LINES", 110))   # size of plain filler lines
items = wc.parse_items(WORDS, filler_lines=FILLER_LINES)
print(len(items), "items:", [(it.text, round(it.share, 3), it.featured) for it in items][:12])'''

SETTINGS = r'''# Canvas and rules. H = canvas height in px (bigger = finer, slower).
H = int(os.environ.get("WOLKE_H", 512))
POLARITY = "light-on-dark"   # or "dark-on-light"
rules = wc.Rules(clearance=0.1, counters=False, z=1.96, order="scan")
target = wc.target_from_image(photo, H, POLARITY).to(device)
W = target.shape[1]
font = wc.Font(FONT, wc.chars_of(items), device=device)
print(f"canvas {W} x {H}, {len(font.chars)} characters in the atlas")
for p in wc.check_feasible(font, items, H, W):
    print("NOT FEASIBLE:", p)
plt.imshow(target.cpu(), cmap="gray_r"); plt.title("target (ink)"); plt.axis("off"); plt.show()'''

EVAL = r'''def evaluate(name, field, seed=0, show=True, check=True, extra=None):
    """Typeset a field, judge it against the target, log it. Returns (score, layout)."""
    t0 = time.time()
    L = wc.Typesetter(font, H, W, items, rules, seed=seed).run(field)
    ink = wc.render(font, L)
    score, per = wc.judge(ink, target)
    problems = wc.validate(font, L, items, rules) if check else []
    rec = wc.log_result(RESULTS, name, score, per, L, dict(seconds=round(time.time() - t0, 1), problems=len(problems), H=H, **(extra or {})))
    print(f"{name}: score {rec['score']:.4f} | per radius {[round(v, 3) for v in rec['per_radius']]} | "
          f"{L.stats['words']} words, fill {L.stats['fill']:.2f} | {rec['seconds']} s | {len(problems)} rule problems")
    for p in problems[:5]:
        print("   rule problem:", p)
    if show:
        light = POLARITY == "light-on-dark"
        img = ink.detach().cpu().numpy()
        plt.figure(figsize=(10, 10 * H / W)); plt.imshow(1 - img if not light else img, cmap="gray", vmin=0, vmax=1)
        plt.axis("off"); plt.title(f"{name}  {rec['score']:.4f}"); plt.show()
    return float(score), L

def save(name, L):
    ink, paper = ("#fff", "#000") if POLARITY == "light-on-dark" else ("#000", "#fff")
    p = os.path.join(OUT, f"{name}.svg")
    open(p, "w", encoding="utf-8").write(wc.to_svg(font, L, ink=ink, paper=paper))
    print("saved", p)'''

COMPARE = r'''# Every run of every notebook, best first.
import pandas as pd
rows = [json.loads(l) for l in open(RESULTS, encoding="utf-8")]
pd.DataFrame(rows).sort_values("score", ascending=False)[["time", "name", "score", "words", "fill", "seconds", "problems", "H"]]'''


def nb(cells, name):
    n = nbf.v4.new_notebook()
    for i, c in enumerate(cells):
        c.id = f"{name.split('_')[0]}-{i:02d}"  # stable ids, so rebuilding changes nothing
    n.cells = cells
    n.metadata = {"accelerator": "GPU", "colab": {"provenance": []}, "kernelspec": {"name": "python3", "display_name": "Python 3"}}
    return n


notebooks = {
    "01_baselines": [
        md("# Wolke 01: baselines\nHand-made design fields, scored by the shared judge. They are the bar the learning approaches have to beat.\n\n"
           "Runtime → Change runtime type → GPU, then run all cells. The judge compares the text image with the target at several blur radii "
           "(normalised, so a lower maximum costs nothing); the score is their weighted mean, small radii weighing most."),
        code(SETUP), code(DRIVE), code(PHOTO), code(WORDS), code(SETTINGS), code(EVAL),
        md("## Uniform rows\nAll filler at its own size, horizontal, weight chosen from the tone underneath."),
        code(r'''smin = min(it.size * H for it in items if it.share > 0)
f_uniform = wc.uniform_field(H, W, smin, target=target, font=font, text="".join(wc.chars_of(items)), device=device)
s_uniform, L_uniform = evaluate("01-uniform", f_uniform)
save("01-uniform", L_uniform)'''),
        md("## Detail-adaptive\nBigger text only where the image is smooth at that scale."),
        code(r'''f_detail = wc.detail_field(target, items, H, W, font=font)
s_detail, L_detail = evaluate("01-detail", f_detail)'''),
        md("## Random field\nWhat a learner starts from: everything undecided."),
        code(r'''smin = min(it.size_range(H)[0] for it in items if it.share > 0)
smax = max(it.size_range(H)[1] for it in items if it.share > 0)
spec = wc.FieldSpec(H, W, smin, smax)
s_random, L_random = evaluate("01-random", spec.field(torch.randn(spec.n, device=device)))'''),
        code(COMPARE),
    ],
    "02_field_search": [
        md("# Wolke 02: field search (one image, no network)\nThe design field for this one photo is a vector of numbers "
           "(coarse maps for size, turn and case; fine maps for weight and width). It starts random and is improved by "
           "evolution strategies: try a population of small random changes, move towards the ones the judge liked. "
           "No rules beyond the format.\n\nEach evaluation is a full layout, so this is slow: watch the seconds per layout in the log "
           "and start small (H = 384)."),
        code(SETUP), code(DRIVE), code(PHOTO), code(WORDS), code(SETTINGS), code(EVAL),
        code(r'''ITERS = int(os.environ.get("WOLKE_ITERS", 60))   # each iteration = POP layouts
POP = int(os.environ.get("WOLKE_POP", 8))        # even: mirrored pairs
SIGMA, LR = 0.5, 0.3
smin = min(it.size_range(H)[0] for it in items if it.share > 0)
smax = max(it.size_range(H)[1] for it in items if it.share > 0)
spec = wc.FieldSpec(H, W, smin, smax)
g = torch.Generator().manual_seed(0)
theta = torch.randn(spec.n, generator=g) * 0.5        # random start
best, best_theta, history = -1, theta.clone(), []
ckpt = os.path.join(OUT, "02_theta.pt")
if os.path.exists(ckpt):
    state = torch.load(ckpt); theta, best, best_theta, history = state["theta"], state["best"], state["best_theta"], state["history"]
    print("resumed at iteration", len(history))'''),
        code(r'''for it in range(len(history), ITERS):
    t0 = time.time()
    eps = torch.randn(POP // 2, spec.n, generator=g); eps = torch.cat([eps, -eps])
    R = []
    for k in range(POP):
        f = spec.field((theta + SIGMA * eps[k]).to(device))
        L = wc.Typesetter(font, H, W, items, rules, seed=it).run(f)   # same seed within an iteration: fair comparison
        R.append(float(wc.judge(wc.render(font, L), target)[0]))
        if R[-1] > best:
            best, best_theta = R[-1], (theta + SIGMA * eps[k]).clone()
    R = torch.tensor(R)
    A = (R - R.mean()) / (R.std() + 1e-8)
    theta = theta + LR / (POP * SIGMA) * (A[:, None] * eps).sum(0)
    history.append(dict(mean=float(R.mean()), max=float(R.max()), best=best, seconds=time.time() - t0))
    torch.save(dict(theta=theta, best=best, best_theta=best_theta, history=history), ckpt)
    print(f"iter {it}: mean {R.mean():.4f}  max {R.max():.4f}  best {best:.4f}  ({time.time() - t0:.0f} s)")'''),
        code(r'''plt.plot([h["mean"] for h in history], label="population mean"); plt.plot([h["best"] for h in history], label="best so far")
plt.legend(); plt.xlabel("iteration"); plt.ylabel("judge score"); plt.show()
s_best, L_best = evaluate("02-field-search", spec.field(best_theta.to(device)), extra=dict(iters=len(history), pop=POP))
save("02-field-search", L_best)'''),
        code(COMPARE),
    ],
    "03_field_model": [
        md("# Wolke 03: field model (all images)\nA small convolutional network looks at a photo and paints the design field for it. "
           "It is trained across many images, starting from random weights, with the judge as the only teacher: for each "
           "image it tries a few noisy versions of its own field and is pushed towards the noise the judge liked "
           "(evolution strategies in the output, ordinary backpropagation inside the network).\n\n"
           "Training images: upload several photos (portraits work best), or just the one photo to start. "
           "Each step costs POP full layouts, so this needs hours on a GPU."),
        code(SETUP), code(DRIVE), code(PHOTO), code(WORDS), code(SETTINGS), code(EVAL),
        code(r'''# Training images (optional: more than the one photo). Square crops, flipped, both polarities.
TRAIN = [photo]
if IN_COLAB:
    print("Upload more training photos (or cancel to train on the one photo):")
    try:
        more = files.upload()
        TRAIN += [Image.open(k).convert("RGB") for k in more]
    except Exception as e:
        print("no extra photos:", e)
print(len(TRAIN), "training photos")
TH = int(os.environ.get("WOLKE_TRAIN_H", 384))   # training canvas (square)

def sample_target(rng):
    im = TRAIN[rng.integers(len(TRAIN))]
    s = int(min(im.size) * rng.uniform(0.6, 1.0))
    x, y = rng.integers(0, im.width - s + 1), rng.integers(0, im.height - s + 1)
    crop = im.crop((x, y, x + s, y + s))
    if rng.random() < 0.5: crop = crop.transpose(Image.FLIP_LEFT_RIGHT)
    pol = "light-on-dark" if rng.random() < 0.5 else "dark-on-light"
    return wc.target_from_image(crop, TH, pol).to(device), pol'''),
        code(r'''import torch.nn as nn, torch.nn.functional as F

class FieldNet(nn.Module):
    """Photo (and polarity) in, field parameters out, in FieldSpec order."""
    def __init__(self, g=12, G=48, ch=48):
        super().__init__()
        self.g, self.G = g, G
        def block(a, b): return nn.Sequential(nn.Conv2d(a, b, 3, padding=1), nn.GroupNorm(8, b), nn.SiLU(), nn.Conv2d(b, b, 3, padding=1), nn.GroupNorm(8, b), nn.SiLU())
        self.e1, self.e2, self.e3 = block(2, ch), block(ch, 2 * ch), block(2 * ch, 4 * ch)
        self.coarse = nn.Conv2d(4 * ch, 7, 1)     # size, 3 turn, 3 case
        self.fine = nn.Conv2d(ch + 2 * ch, 2, 1)  # weight, width
        for m in (self.coarse, self.fine): nn.init.zeros_(m.weight); nn.init.zeros_(m.bias)
    def forward(self, target, light):
        x = F.interpolate(target[None, None], size=(192, 192), mode="area")
        x = torch.cat([x, torch.full_like(x, 1.0 if light else -1.0)], 1)
        a = self.e1(x); b = self.e2(F.avg_pool2d(a, 2)); c = self.e3(F.avg_pool2d(b, 2))
        co = self.coarse(F.adaptive_avg_pool2d(c, self.g))
        fi = self.fine(torch.cat([F.adaptive_avg_pool2d(a, self.G), F.adaptive_avg_pool2d(b, self.G)], 1))
        return torch.cat([co[0, :1].flatten(), co[0, 1:4].flatten(), co[0, 4:7].flatten(), fi[0, :1].flatten(), fi[0, 1:2].flatten()])

net = FieldNet().to(device)
opt = torch.optim.Adam(net.parameters(), lr=1e-3)
print(sum(p.numel() for p in net.parameters()), "parameters")'''),
        code(r'''STEPS = int(os.environ.get("WOLKE_STEPS", 300))
POP = int(os.environ.get("WOLKE_POP", 8))
SIGMA = 0.5
rng = np.random.default_rng(0)
smin = min(it.size_range(TH)[0] for it in items if it.share > 0)
smax = max(it.size_range(TH)[1] for it in items if it.share > 0)
tspec = wc.FieldSpec(TH, TH, smin, smax)
ckpt = os.path.join(OUT, "03_net.pt"); log = []
if os.path.exists(ckpt):
    st = torch.load(ckpt); net.load_state_dict(st["net"]); opt.load_state_dict(st["opt"]); log = st["log"]
    print("resumed at step", len(log))
for step in range(len(log), STEPS):
    t0 = time.time()
    tgt, pol = sample_target(rng)
    out = net(tgt, pol == "light-on-dark")
    eps = torch.randn(POP // 2, out.numel(), device=device); eps = torch.cat([eps, -eps])
    R = []
    for k in range(POP):
        f = tspec.field((out.detach() + SIGMA * eps[k]))
        L = wc.Typesetter(font, TH, TH, items, rules, seed=step).run(f)
        R.append(float(wc.judge(wc.render(font, L), tgt)[0]))
    R = torch.tensor(R, device=device)
    A = (R - R.mean()) / (R.std() + 1e-8)
    loss = -(A[:, None] * eps * out[None]).sum() / (POP * SIGMA)   # gradient = the ES estimate, backpropagated
    opt.zero_grad(); loss.backward(); opt.step()
    log.append(dict(mean=float(R.mean()), max=float(R.max()), seconds=time.time() - t0))
    if step % 5 == 0:
        torch.save(dict(net=net.state_dict(), opt=opt.state_dict(), log=log), ckpt)
        print(f"step {step}: mean {R.mean():.4f}  max {R.max():.4f}  ({time.time() - t0:.0f} s)")'''),
        code(r'''plt.plot(np.convolve([l["mean"] for l in log], np.ones(10) / 10, mode="valid")); plt.xlabel("step"); plt.ylabel("judge score (moving mean)"); plt.show()
# the trained model on the real photo, at full size
smin = min(it.size_range(H)[0] for it in items if it.share > 0); smax = max(it.size_range(H)[1] for it in items if it.share > 0)
spec = wc.FieldSpec(H, W, smin, smax)
with torch.no_grad():
    v = net(target, POLARITY == "light-on-dark")
s_model, L_model = evaluate("03-field-model", spec.field(v), extra=dict(steps=len(log), pop=POP))
save("03-field-model", L_model)'''),
        code(COMPARE),
    ],
}

if __name__ == "__main__":
    if "--run" in sys.argv:  # dry run of one notebook's code here, without Colab
        name = sys.argv[sys.argv.index("--run") + 1]
        src = "\n\n".join(c.source for c in notebooks[name] if c.cell_type == "code" and "import pandas" not in c.source)
        os.environ.setdefault("MPLBACKEND", "Agg")
        exec(compile(src, name, "exec"), {"__name__": "__main__"})
    else:
        for name, cells in notebooks.items():
            nbf.write(nb(cells, name), HERE / f"{name}.ipynb")
            print("wrote", name)
