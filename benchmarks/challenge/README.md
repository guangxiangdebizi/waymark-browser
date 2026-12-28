# Challenges: telling them apart, local solvers, taking over

```bash
npm run bench:challenge                                         # all three sets; about 3 hours, most of it the solvers
npm run bench:challenge -- --only classifier,takeover           # without Python; about 15 minutes; this is the gate
npm run bench:challenge -- --only solvers --kinds text_image --samples 50 --python python
```

Offline, on pages of this repository. Writes `result.json` and `report.md` to `results/latest` (`--out FOLDER`). The solvers need Python with `python/requirements.txt` (`--python`, or `WAYMARK_PYTHON`).

## Sets

| Set | What | Truth |
|---|---|---|
| `classifier` | 400 pages: one-time code, challenge, both, plain form; 25 templates each, in English, Chinese, German and Japanese; in the page, a frame, a frame in a frame; five kinds of code field and five kinds of challenge | The generator made the page as this class. **No person has labelled them**, so the set cannot say where people would disagree |
| `solvers` | 300 each of an image with text, a slider with one gap, and characters to click in order, at three levels | The server judges the first answer |
| `takeover` | A person takes over at a challenge, straight in the tab or through Waymark's live view: solved, not solved, solved on another site, cancelled, solved and repeated; 5 rounds each | The site's record of what it received |

Everything is drawn from `--seed`; the same seed gives the same pages and samples.

The solver samples are made for this measurement and look like nobody's product. They show whether a change made a solver better or worse, and not how it does on a site. Sign-ins by QR code, codes by SMS and risk checks of real sites are done by people and are not part of this.

## Gate

The exit code is 1 when more one-time-code pages are taken for a challenge than in `baseline.json`, when a code does not reach the site that did before, or when a takeover goes wrong. Run it after a change to `src/challenge/classifier.ts`. After an improvement, `--write-baseline` writes the new numbers; a baseline that got worse needs a reason in the commit.

A page counts as taken for a challenge when Waymark opens a challenge job for it: the agent is then told to solve something that is not there, and after two tries a person is asked.
