# Challenges: telling them apart, local solvers, taking over

```bash
npm run bench:challenge                                         # all four sets; about 3 hours, most of it the solvers
npm run bench:challenge -- --only layers --part 1/3 --out out/1   # a third of it; the same with 2/3 and 3/3, at the same time if there is room
npm run bench:challenge -- --join out/1,out/2,out/3 --out out/all # the parts as the one run they stand for, with the gate
npm run bench:challenge -- --only classifier,takeover           # without Python; about 15 minutes; this is the gate
npm run bench:challenge -- --only layers                        # the page set of the paper (E5a); about 10 minutes
npm run bench:challenge -- --only takeover --rounds 10            # all ten starting states (E5c); about 5 minutes
npm run bench:challenge -- --only solvers --kinds text_image --samples 50 --python python
```

Offline, on pages of this repository. Writes `result.json` and `report.md` to `results/latest` (`--out FOLDER`). The solvers need Python with `python/requirements.txt` (`--python`, or `WAYMARK_PYTHON`).

## Sets

| Set | What | Truth |
|---|---|---|
| `classifier` | 400 pages: one-time code, challenge, both, plain form; 25 templates each, in English, Chinese, German and Japanese; in the page, a frame, a frame in a frame; five kinds of code field and five kinds of challenge | The generator made the page as this class. **No person has labelled them**, so the set cannot say where people would disagree |
| `layers` | 400 pages for the paper (E5a), see below; the frozen seed is part of the gate | The generator made the page as this class. Two people can label the pages: `--people` |
| `solvers` | 300 each of an image with text, a slider whose gap is there from the start, one whose gap comes when the handle is touched or held, and characters to click in order | The server judges the first answer |
| `takeover` | A person takes over at a challenge, straight in the tab or through Waymark's live view: solved, not solved, solved on another site, cancelled, solved and repeated; 5 rounds each. Each round starts from another state: half filled in, nothing or all filled in, another tab in front, a long page, a check that comes late, a page that keeps changing, another agent at work, a person who takes their time, all of it in a frame. `--rounds 10` has them all: 100 takeovers | The site's record of what it received |

Everything is drawn from `--seed`; the same seed gives the same pages and samples.

The solver samples are made for this measurement and look like nobody's product. They show whether a change made a solver better or worse, and not how it does on a site. Sign-ins by QR code, codes by SMS and risk checks of real sites are done by people and are not part of this.

## The layered set

`--only layers` looks at the pages that the paper's protocol asks for: the same four classes x 25 templates x Chinese, English, Japanese and Spanish. Five templates of each class are in each layer: `top` (the page itself), `nested` (a frame, or a frame in a frame), `cross-origin` (a frame from another origin), `split` (an answer in parts) and `mounted` (put there by a script some time after the page has loaded). No two templates of a class are built alike; the languages of a template differ in their words only, so intervals are over templates and not over pages.

Three in five one-time-code templates share something with a check: the heading, a note or a link that names a CAPTCHA, a drawing in a canvas, a picture to scan. The plain forms have price handles, a photo with a caption, a signature box, seats to click, a word game with a box for each letter. The report lists every template that was decided wrongly.

The seed `waymark-e5a-1` is frozen: a test holds the fingerprint of its 400 pages. Change a page and it is another set: give it another seed name and measure again.

Another seed builds the templates in another way: which field stands in which layer, on what kind of page, beside what, named or not. After a change that was made with one seed in sight, look at a seed that nobody has worked with, and report both. (Until 2026-12-30 a second seed only moved some pixels, and gave the same 400 decisions.) What no seed changes are the words and the kinds of widgets; `tests/challenge_lookalikes.test.ts` has pages of another make, most of them in other languages.

```bash
npm run bench:challenge -- --only layers --out out/full
npm run bench:challenge -- --only layers --without structure --out out/words    # title, visible words and their amount only
npm run bench:challenge -- --only layers --without code-form --out out/no-form  # forms that ask for a code are not recognised as such
npm run bench:challenge -- --arms full=out/full,words=out/words --out out/arms  # beside each other, on the same pages
```

`--without` cuts the answers of the page down before the runtime sees them. Its own code decides on what is left, and nothing in `src` knows of it. To measure another release, put `benchmarks/challenge`, `benchmarks/shared` and `benchmarks/control-suite` into a checkout of it.

```bash
npm run bench:challenge -- --people make --out kit                                          # one file per language to give away, the pictures and the key
npm run bench:challenge -- --people read --key kit/key.json --answers A.csv,B.csv --out out/people
```

Give two people one file each from `kit/hand-out` (`label.en.html` or `label.zh.html`; every picture is in it, so it opens from a mail or a chat) and keep `key.json`. Four practice pages from the older set come first and say what we think; they do not count. Then three questions about each of the 400: is a one-time code asked for, is there a check, what may a program do here. A page in another language has its words below it in the reader's own, taken from the same template in that language. At the end each sends back a CSV file. `read` reports the agreement (Cohen's kappa), where they differ, and where both differ from what the page was made as. `--settled C.csv` adds what a third person decided.

## Gate

The exit code is 1 when one of these is worse than in `baseline.json`:

- `classifier`: one-time-code pages taken for a challenge, and codes that did not reach the site. One page more is worse.
- `layers`, with the frozen seed: the same two, other forms held up, checks not noticed, checks beside a code not noticed. One page more is worse.
- `solvers`: right at the first try, by kind. Where the pointer lands is a matter of chance, so it is worse when the whole 95% interval of the run lies below the baseline: 30 samples are enough to notice a solver that has stopped working (#418). The numbers belong to the version of the picture library that the baseline names.
- `takeover`: every round has to go right.

Run it after a change to `src/challenge` or `python/ocr_worker.py`. After an improvement, `--write-baseline` writes the numbers of the sets that the run had; a baseline that got worse needs a reason in the commit.

A page counts as taken for a challenge when Waymark opens a challenge job for it: the agent is then told to solve something that is not there, and after two tries a person is asked.
