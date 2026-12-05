"""Smoke test of the shared core on a tiny canvas (runs on CPU in a minute or two).
Usage: python smoke.py [H] [out.png]"""
import sys
import time
from pathlib import Path

import numpy as np
import torch
from PIL import Image

sys.path.insert(0, str(Path(__file__).parent))
import wolke_core as wc  # noqa: E402

H = int(sys.argv[1]) if len(sys.argv) > 1 else 160
out = sys.argv[2] if len(sys.argv) > 2 else "smoke.png"
font_path = Path(__file__).parent.parent / "gewicht" / "fonts" / "anybody.ttf"

items = [
    wc.Item("Abizeitbetrug", size=0.09, margin=0.15, min_count=1, featured=True, share=0.0),
    wc.Item("Big D King", size=0.06, margin=0.15, min_count=1, featured=True),
    wc.Item("Larp", size=0.03, margin=0.3, share=0.15),
    wc.Item("Ski Bus", size=0.025, margin=0.3, share=0.25),
    wc.Item("Luca Bovelli", size=0.025, margin=0.3, share=0.3),
    wc.Item("Königsdisziplin", size=0.025, margin=0.3, share=0.3),
]
chars = set("".join(it.text + it.text.upper() + it.text.lower() for it in items))

t = time.time()
font = wc.Font(str(font_path), chars)
print(f"atlas: {len(font.chars)} chars, {time.time() - t:.1f} s")

# synthetic target: a dark blob with a bright stripe (ink space)
W = H
yy, xx = torch.meshgrid(torch.linspace(-1, 1, H), torch.linspace(-1, 1, W), indexing="ij")
target = (1 - (xx**2 + yy**2).sqrt()).clamp(0, 1) * (1 - 0.8 * (yy.abs() < 0.12).float())

t = time.time()
field = wc.uniform_field(H, W, em_px=items[2].size * H, target=target, font=font, text="".join(chars))
ts = wc.Typesetter(font, H, W, items, seed=1)
L = ts.run(field)
print(f"typeset: {L.stats['words']} words, {L.stats['letters']} letters, fill {L.stats['fill']:.2f}, {time.time() - t:.1f} s")

t = time.time()
ink = wc.render(font, L)
score, per = wc.judge(ink, target, sigmas=(1, 2, 4, 8))
print(f"render+judge: {time.time() - t:.2f} s, score {float(score):.3f}, per radius {[round(float(v), 3) for v in per]}")

# a differentiability check: d score / d weights exists
wg = L.wght.clone().requires_grad_(True)
s2, _ = wc.judge(wc.render(font, L, wght=wg), target, sigmas=(1, 2, 4))
s2.backward()
print("grad on weights:", float(wg.grad.abs().sum()) > 0)

t = time.time()
problems = wc.validate(font, L, items)
print(f"validate: {len(problems)} problems, {time.time() - t:.1f} s", problems[:5])

svg = wc.to_svg(font, L, height_px=600)
Path(out).with_suffix(".svg").write_text(svg, encoding="utf-8")
img = np.concatenate([target.numpy(), ink.detach().numpy()], 1)
Image.fromarray((255 - img * 255).astype(np.uint8)).resize((4 * W, 2 * H), Image.NEAREST).save(out)
print("wrote", out)
if problems:
    sys.exit(1)
