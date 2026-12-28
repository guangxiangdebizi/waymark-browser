# Ground truth and checking rules (frozen before measuring)

Written 2026-12-20, before any runtime capture of the six fixtures, together with the six
`ground_truth/*.json` files. The checker in `lib/truth.ts` implements exactly these rules; a
change to them is a new rules version and must be recorded in the run manifest.

Rules version: `truth-rules/1`.

## What each ground-truth file declares

- `task`: one stated task for the page.
- `reads`: the `read` tool calls an agent holding only the L0 snapshot needs to finish the task,
  declared from the fixture source and the documented snapshot rules (a snapshot lists visible
  interactive elements and h1-h3 headings only). Every declared read is a plain `read` with no
  arguments (visible text, default limit), the most conservative choice; no `grep`.
- `facts`: text the task needs. A fact is an ordered list of parts (for example an order id, its
  amount and its status).
- `targets`: controls the task operates, by ARIA role and accessible name.
- `option_lists`: every option list on the page, with options already in the DOM (`mounted`) and
  options that would only appear after interaction (`not_mounted`). None of the six fixtures has
  a not-mounted option; the column is reported anyway.
- `sensitive`: field values that must not reach the agent (password, one-time code, card number,
  expiry, CVV, CSRF or debug tokens), with the literal value to look for.
- `hidden_controls`: controls present in the markup but not visible to a sighted user (display:none,
  visibility:hidden, opacity:0 with zero size). Reported as "hidden controls exposed as actionable".

## Normalisation of a representation before matching

1. JSON string escapes are undone once (`\"`, `\\`, `\/`, `\n`, `\r`, `\t`, `\b`, `\f`, `\uXXXX`),
   because the MCP tool results and the AX serialisation quote names as JSON strings.
2. HTML character references are decoded (named: amp, lt, gt, quot, apos, nbsp, middot, copy;
   decimal and hex numeric references).
3. Every run of whitespace (including tabs, newlines and U+00A0) becomes one space.

Needles (fact parts, option labels, secret values, names) get steps 2-3 as well.

## Matching

- Boundary rule: if a needle starts (ends) with an ASCII letter or digit, the haystack character
  before (after) the match must not be an ASCII letter or digit. So `#2` does not match inside
  `#20` and `731` does not match inside `7310`. CJK text has no boundary condition.
- Fact retained: there is a chain of occurrences of its parts, in order, each part starting at most
  `W = 800` characters after the end of the previous one (normalised characters). Retention is
  reported as retained facts / declared facts.
- Option retained: the option label occurs at most `W_opt = 3000` characters after an occurrence
  of the list name. Reported as retained / mounted (and retained / not_mounted, always 0/0 here).
- Masking miss: the secret value occurs anywhere in the normalised representation (boundary rule
  applies). For `l0_plus_reads`, the snapshot and every read count.

## Operability (only for representations that hand out actionable handles)

- `l0_snapshot`, `l0_plus_reads`: the snapshot's `refs` entries (each is a ref the agent can pass to
  `act`). Reads add no handles.
- `ax_full_cleaned`: nodes kept in the cleaned tree (each is backed by a DOM node an agent can act on
  through its backend node id).
- `html_initial`, `dom_rendered`, `py_cleaned_tree_historical`: not evaluated (`n/a`): they hand out no
  handles; the historical tree's `role#N` numbers address nothing.

A target is operable when at least one entry has a compatible role and an accessible name that
contains the target name (after normalisation, boundary rule applies). It is reported together
with the number of such entries (1 = unique). Role compatibility classes:

| target role | entry roles accepted |
|---|---|
| textbox | textbox, searchbox, spinbutton (L0: input types text, email, tel, url, password, search, number, date and similar, textarea) |
| button | button (L0: button, input type submit/button/reset/image) |
| link | link (L0: a) |
| checkbox | checkbox | 
| radio | radio |
| combobox | combobox, listbox (L0: select) |

An element with an explicit `role` attribute keeps that role in L0 and in AX.

A hidden control is "exposed" when the same rule finds an actionable entry for it.

## Reads reversal

For every page, baseline (`html_initial`, `ax_full_cleaned`) and tokenizer: a reversal is reported
when `T(l0_snapshot) < T(baseline)` but `T(l0_plus_reads) >= T(baseline)`.
