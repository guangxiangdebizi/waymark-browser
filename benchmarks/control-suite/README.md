# Control suite: hard pages, and input as a page receives it

```bash
npm run bench:control                                   # everything, about 8 minutes, offline, no model
node benchmarks/control-suite/run.mjs --repeat 1 --no-biometrics          # the hard pages once, about 2 minutes
node benchmarks/control-suite/run.mjs --only html5-drag,popup --no-biometrics
```

Writes `result.json` and `report.md` to `benchmarks/control-suite/results/latest` (`--out FOLDER`). The exit code is 1 when a scenario fails, or when Waymark's input lies in no more of the ranges than that of Playwright alone. `--headed` shows the browser, `--repeat` runs each scenario so often (3), `--rounds` goes round the targets so often (2). `WAYMARK_CHROME` names another browser. Committed results are in `results/`.

It is a measuring tool. Nothing in `src/` is adjusted to what it prints, and a value inside a range does not say that a site takes the input for a person's.

## Hard pages

`fixture.ts` serves pages on 127.0.0.1 and, as another site, on localhost: a frame of another site, two levels of shadow DOM, a hidden file input, alert and confirm, a window that a click opens, a download behind a link and one that the page makes itself, a rich text editor, a canvas, a list drawn anew under an old ref, a page whose last picture takes 12 seconds, a server that answers after 12, HTML5 drag and drop, and a pointer drag.

`scenarios.ts` does each task as an agent would: a snapshot, a name from it, an action. No selector of the page is known to it. The page's own record, or what the server received, decides whether it passed.

The time of every action is split into stages by wrapping the runtime from outside (`stages.ts`). If a method it wraps is renamed, the suite stops and says which.

## Input

The same task for each arm: 33 clicks across a circle of 16 targets, a text of 149 characters, a scroll. Arms are Waymark as it comes, on a page that counts as any other site (`browser.inputRules`; it would take the short way on one of this computer), and Playwright alone (`click`, `pressSequentially` and `mouse.wheel` with their defaults) as the control.

`human.ts` holds the ranges. Each has a source with year and sample. Where a paper gives mean and standard deviation over its participants, the range is the mean plus and minus two. A measure for which no published figure was found is shown and not judged; if you know a source, add it there. The circle has the layout of MacKenzie et al. (2001), so their figures for the path apply to it.

`biometrics.ts` turns events into numbers and is tested by itself (`test/`): a key is paired with its own release, so rollover and Shift do not mix up the holds, and a path is sampled 40 times a second as in the paper.
