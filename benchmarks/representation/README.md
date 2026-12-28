# Representation benchmark (E1 / Table 1)

[Waymark 0.40.1 results](results/2026-12-27-e1345a6/report.md) include all 216 counts on Chrome 161.
On the six fixtures the snapshot exposed all 14 action targets but only 8 of the 67 facts. With the
declared reads it retained all 67 facts. Neither view exposed any of the 17 hidden controls as actionable.
These are local fixtures and do not cover the planned second-stage sites.

## The question

For one page in one state, how many tokens does an agent receive under each way of showing it the page,
and what does each way keep or lose of what a stated task needs? Every number here is measured on the
shipped runtime in a real browser: the snapshot is the text the MCP `snapshot` tool returns, the
accessibility tree is the browser's own. Nothing is emulated except the one column marked historical.

## What the table cannot tell you

- **Shorter is not cheaper per task.** A task costs every request in it: steps, re-snapshots, diffs,
  reads, retries, cache hits. This table is one observation of one page state. Cost per successful
  task is experiment E2.
- **Six fixtures are not a sample of the web.** They are local pages written for the 2026-12-09
  measurement (no subresources, no web fonts, no framework). n = 6 pages. Reloads measure stability;
  they are not extra pages and never enter n.
- **The AX column is our serialisation of the browser's tree**, with fixed rules (below). Playwright MCP,
  browser-use and others serialise differently; this is a reference point, not "what other agents send".
- **cl100k_base and o200k_base are OpenAI tokenizers.** Claude, DeepSeek and other models tokenize the same
  text differently; the ratios move with the tokenizer.
- **A fact being present is not a fact being understood**, and ground truth was written by one person from
  the fixture source; it was not independently annotated.
- **Static pages only.** Nothing was clicked or typed; fields that appear after interaction were not revealed.

## Representations (the 216 counts: 6 pages x 3 loads x 6 representations x 2 tokenizers)

| column | what it is | source |
|---|---|---|
| `html_initial` | the bytes the server sent (the fixture file, CRLF line ends as stored) | fixture server |
| `dom_rendered` | `document.documentElement.outerHTML` after the readiness condition, before the snapshot | browser |
| `ax_full_cleaned` | `Accessibility.getFullAXTree` for every frame, serialised with rules `ax-clean/1` | browser (CDP) |
| `l0_snapshot` | the MCP `snapshot {page}` tool result text exactly as an MCP client hands it to the model: the untrusted-content envelope around the pretty-printed JSON reply, which carries the compact `text` **and** a `refs` map | released runtime |
| `l0_plus_reads` | `l0_snapshot` plus the text of each `read` the ground truth declares for the task (each a separate tool result; token counts add) | released runtime |
| `py_cleaned_tree_historical` | **historical, non-browser**: the 2026-12-09 Python "cleaned_a11y_tree", reproduced by running that script's unchanged function on the same files | `historical/` |

Not in the 216 (diagnostics, reported separately): `l0_text_field` (only the snapshot's `text` field,
the part the 2026-12-09 script emulated), `ax_full_uncleaned` (AX rules 1-2 only),
`py_snapshot_historical` (the 2026-12-09 Python "waymark_snapshot", reproduced) and `html_initial_lf`
(the fixture with LF line ends, what the 2026-12-09 script read).

## Ratios

A page's value is the mean of its loads. Against a baseline B (`html_initial` or `ax_full_cleaned`):
per page `1 - T_repr / T_B`; page-weighted mean over pages; pooled `1 - sum T_repr / sum T_B`, always with
numerator and denominator. A page missing either side is left out of that comparison and the number of
pages used is printed. Negative means larger than the baseline. A reads reversal is a page where
`T(l0_snapshot) < T(B)` but `T(l0_plus_reads) >= T(B)`.

## Ground truth (`ground_truth/`, written before measuring)

One file per fixture: the stated task, the reads it needs (declared before measuring; always a plain
`read`), necessary facts, operable targets (role and name), option lists (mounted / not mounted), sensitive
values and hidden controls. Matching rules (`truth-rules/1`) are in
[ground_truth/RULES.md](ground_truth/RULES.md): fact retention, option retention, masking misses,
target operability (only where the representation hands out actionable handles: L0 refs, AX nodes) and
hidden controls exposed as actionable.

## AX serialisation rules `ax-clean/1` (fixed before measuring, `lib/axSerialize.ts`)

1. Nodes with `ignored: true` are dropped; their non-ignored descendants move up, in order.
2. `InlineTextBox` nodes are dropped with their subtrees.
3. Unnamed `generic` / `none` / `presentation` nodes with no value, description or listed property are
   spliced out; children move up.
4. A `StaticText` child whose text equals its parent's non-empty name is dropped.
5. One line per node, two spaces per depth: `role "name" value="..." description="..." properties`, with
   properties in the fixed order level, checked, pressed, selected, expanded, disabled, readonly, required,
   invalid, multiselectable, modal, haspopup, autocomplete, orientation, valuemin, valuemax, valuetext, url.
   True booleans print as a bare key, false ones not at all. Not printed: focusable, focused, editable,
   settable, live-region properties and node-id relations (labelledby, controls, owns...).
6. Children in CDP `childIds` order; several roots by numeric node id.
7. Main frame first; every other frame from `Page.getFrameTree` (depth-first) follows under
   `Frame <n>: <url>`, indented one level. If any frame's call fails, the column is missing for that load.

Known consequences, kept as measured: a filled textbox keeps a `StaticText` child repeating its value, and
`LabelText` nodes repeat the name of the field they label. Rule 4 only removes text equal to the parent's
name; no rule was added after seeing data. `ax_full_uncleaned` shows how much rules 3-4 remove.

## Frozen conditions (recorded per run in `manifest.json`)

- Runtime: `BrowserRuntime` + `ChallengeBroker` + `createMcpServer` from `src/`, in-process, connected to the
  MCP SDK `Client` over `InMemoryTransport`. Release defaults (`config/default.json`,
  `config/development.json`; no `config/local.json`, no settings file) except: headless; fresh profile and
  audit folders per round; `browser.persona: off` (host identity, so viewport, fonts and user agent are the
  host browser's rather than a generated persona's); no ambient mouse; no egress probe; no screenshots;
  OCR prewarm off (challenge detection stays on).
- Engine: `executablePath: auto` uses an installed Chromium-family browser. Set `WAYMARK_CHROME` to
  select its executable. Each round records the product string from CDP `Browser.getVersion`.
- Pages: served from `http://127.0.0.1:47156/fixtures/<name>` (fixed port, falls back to a free one and
  records it), `cache-control: no-store`; the fixture SHA-256 sums are checked before measuring and the
  served bytes' SHA-256 per load.
- Loads: three rounds; each round is a fresh runtime and browser profile, opens one warm-up tab, then
  opens each page in a new tab through MCP `navigate {url, newTab: true}`; the page order rotates per
  round. Readiness: runtime navigate, then the load event, `document.fonts.ready` and two animation frames.
  No scrolling; viewport, DPR, scroll position, fonts used (CSS.getPlatformFontsForNode) and resource
  requests are recorded per load.
- Retries: an attempt whose page was never requested from the fixture server (the MCP `navigate` call
  failed before the tab started loading, e.g. the client's 60 s request timeout) is infrastructure, not a
  page result: it is retried in a new tab of the same round, at most three attempts per load, and every
  failed attempt stays in `capture.json` (`failedAttempts`) and `integrity.csv`. A failure after the page
  was served is recorded as missing and never retried.
- Same state: capture order is DOM, AX tree, snapshot, reads, then the DOM again. The
  snapshot keeps refs in an isolated world. The second DOM must equal the first byte for byte. Older
  captures also include a comparison with legacy `data-agent-ref` attributes removed.
- Network stubs: none needed; the fixtures load no subresources. The fixture server log is kept per load.
- Tokenizers: `js-tiktoken` 1.0.21 (devDependency, exact version; JavaScript port of tiktoken with bundled
  ranks, no network), `cl100k_base` and `o200k_base`, rank-file SHA-256 in the manifest. Special-token text
  is encoded as ordinary text. On the 2026-12-09 texts it reproduces all 36 historical counts exactly.

## Run it

```bash
npm ci
# historical column (once): an isolated venv with the pinned parser versions
python -m venv benchmarks/representation/historical/.venv
# On Windows use .venv/Scripts/python.exe in place of .venv/bin/python.
benchmarks/representation/historical/.venv/bin/python -m pip install -r benchmarks/representation/historical/requirements.txt
npm run bench:representation                  # needs a clean tree; writes results/<UTC date>-<commit>/
npm run bench:representation -- --analyze-only benchmarks/representation/results/2026-12-27-e1345a6
node --import tsx --test benchmarks/representation/test/*.test.ts  # unit tests and one browser test
```

If the historical script cannot run, the report includes the reason for the missing column.
Set `REPR_BENCH_SKIP_BROWSER=1` to skip the browser test. The full benchmark test suite is `npm run test:bench`.

## Publication note

The historical invoice URL now uses `box1.qa1.example`. Local paths have been shortened.
The script and two historical invoice texts have updated SHA-256 values. Both tokenizers
produce the original counts. The six HTML fixtures and browser captures are unchanged.

## Files

- `run.ts`: capture and analysis entry point. `lib/capture.ts`: fixture server, runtime, MCP client, one
  load. `lib/axSerialize.ts`, `lib/truth.ts`, `lib/tables.ts`, `lib/tokens.ts`: pure parts. `lib/analyze.ts`:
  counts, checks, CSV and the generated `report.md`.
- `fixtures/`: the six pages, byte-identical to the 2026-12-09 files (`SHA256SUMS`); the historical generator
  reproduces them byte for byte. `.gitattributes` keeps them free of line-end conversion.
- `historical/`: the 2026-12-09 script, CSV and report; `py_serialize.py` runs its two serialisers.
- `results/<run>/`: `run.json`, `manifest.json`, `counts.csv` (the 216), `reductions.csv`, `truth.csv`, `reversals.csv`,
  `volatility.csv`, `integrity.csv`, `diagnostics.csv`, `report.md` (generated) and
  `raw/` (every captured text, gzipped AX node lists, per-load `capture.json`).
