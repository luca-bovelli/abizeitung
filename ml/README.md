# Wolke ML

Experiments for the word-cloud portrait: one shared core, several approaches, one judge.

| notebook | approach | open in Colab |
|---|---|---|
| 01_baselines | hand-made design fields (the bar to beat) | [open](https://colab.research.google.com/github/luca-bovelli/abizeitung/blob/main/ml/01_baselines.ipynb) |
| 02_field_search | one image: the field is searched directly, from random (evolution strategies) | [open](https://colab.research.google.com/github/luca-bovelli/abizeitung/blob/main/ml/02_field_search.ipynb) |
| 03_field_model | all images: a network paints the field, trained by the judge | [open](https://colab.research.google.com/github/luca-bovelli/abizeitung/blob/main/ml/03_field_model.ipynb) |

In Colab: Runtime → Change runtime type → GPU, then run all. Every notebook appends its scores
to `results.jsonl` (in Google Drive if `USE_DRIVE = True`), and the last cell compares all runs.

`wolke_core.py` holds everything shared: the Anybody atlas over weight × width, the renderer,
the typesetter (the format: no overlaps, items never split, sizes and word shares inside
their margins, 0/±90°, counters setting), the judge (ink space, paper beyond the edge, several
blur radii, normalised), validation and SVG export. `smoke.py` checks it on a small canvas
(GitHub Actions runs it on every change); `make_notebooks.py` builds the notebooks.
