# Recipes: automations a person can pick, fill in, run or schedule

A recipe is a piece of repeated web work kept as a plaza package: publishing a video to a back office, reading the
newest works of a list of creators, checking that the accounts are still signed in. A person picks it, fills in a form
drawn from its inputs, and runs it once or on a schedule; what they look at afterwards is its receipt. An agent can run
the same recipe with the same inputs, and gets the same receipt.

A script you have already needs none of what follows: [mounting.md](mounting.md) makes a recipe of it in one step.

A recipe is the `recipe` format of an `automation` package ([plaza.md](plaza.md)). It is installed, granted, updated
with a diff and rolled back like every other package, it runs in the one automation runner and it is scheduled by the
one scheduler. There is no second format next to it.

## The format

```json
{ "kind": "automation", "id": "studio.publish-video", "version": "1.0.0", "description": "Uploads and publishes a video.",
  "automation": { "format": "recipe", "effects": "publish", "pack": "site.studio.example",
    "recipe": {
      "origins": ["https://studio.example"],
      "inputs": { "required": ["video", "title"], "properties": {
        "video": { "type": "string", "format": "file", "title": "Video file" },
        "title": { "type": "string", "maxLength": 55 },
        "chapters": { "type": "array", "maxItems": 20, "items": { "type": "object", "properties": { "at": { "type": "integer" }, "title": { "type": "string" } } } } } },
      "phases": [
        { "name": "upload", "effect": "draft", "budgetMs": 600000, "irreversible": true,
          "alreadyDone": { "open": "https://studio.example/drafts", "when": { "exists": { "role": "link", "name": "{{inputs.video|basename}}" } } },
          "steps": [ { "kind": "navigate", "url": "https://studio.example/upload" }, { "kind": "upload", "target": "upload input", "files": "{{inputs.video}}" },
                     { "kind": "waitUntil", "until": { "exists": "upload done" }, "timeoutMs": 600000 } ] },
        { "name": "publish", "effect": "publish", "irreversible": true, "prepare": [ ... ], "steps": [ { "kind": "click", "target": "publish button" } ] } ],
      "checks": [ { "field": "title", "target": "title field", "expect": "{{inputs.title}}" } ],
      "receipt": { "fields": ["moderation"], "screenshots": "checks" } } } }
```

The whole reference recipe is [`tests/fixtures/recipes/studio-publish.waymark.json`](../tests/fixtures/recipes/studio-publish.waymark.json),
with the site pack of its back office beside it. The schema is `src/core/plaza/recipe.ts`.

| Field | What it holds |
|---|---|
| `inputs` | JSON Schema of the form: text (`format`: `file`, `secret`, `url`, `multiline`), `enum`, number, integer, yes/no, and lists of text, numbers or small objects. A list may say with `maxItems` how long it can be; without it, a run goes as far as the list it is given. `order` is the order of the form. |
| `origins` | Every page the run reaches is checked against these, after each navigation and after each click. Left out: the origins of the site packs the recipe uses. |
| `signIn` | The sign-in it needs (`site`), never a password. The person chooses the profile that has it. |
| `phases` | Named phases, in order, each with its own `budgetMs` (2 minutes when left out) and `effect`. |
| `checks` | Read-backs before the phase that needs a grant (or the phase named in `before`). |
| `receipt` | Which values a run keeps in its receipt, and when it takes screenshots: on a failed check (`checks`, the default), after every phase (`phases`), or never. |
| `effects` (in `automation`) | The highest effect of its phases; the manifest is refused when they differ. |

There is no ceiling on steps, phases, rounds, rows or minutes in a recipe of your own. A package from somebody else
is held to [the limits for foreign packages](plaza.md#limits-for-packages-from-somebody-else).

Add `words` alongside `name` and `description` in the manifest to translate labels. Use the exact original label as the key.
For example, `{"zh-CN": {"Video file": "视频文件"}}` supplies the Simplified Chinese label for “Video file”. The console uses the original label when no translation is available.

### Effects and grants

`read < draft < publish < delete < pay`. A run takes `read` and `draft` phases when it is asked to. A phase above `draft`
starts only when a person granted that effect **for this run** (or for that schedule, see below). Without the grant the
run stops before the phase with the status `gated`: the draft is ready, the checks have read it back, and the receipt
says what would happen next. Granting it and running again goes on from there; nothing before is repeated. **Not this
time** (`waymark recipes stop <run>`) gives it up: its tab is closed, and running it again later comes back to the same place.

A run of a schedule that stops there has not ended (`status: interrupted`, `code: GATED`), whoever started it. It is on
Home and on the schedule, where one press allows this run, or gives it up. A schedule that comes after it, after a success
or after any end, waits as well: it starts once when the run was let go on and has ended, on whichever page or command line
that was. When the run was given up, only a schedule that waits for any end starts.

A phase with the effect `read` has no click, entry, choice or upload: a click can submit, in any language, so it belongs
to a phase that is at least `draft`. The runner cannot tell what a click does; the effect is the recipe's word, which the
person sees before installing (each phase with its effect).

### Steps

| Step | Does |
|---|---|
| `navigate {url}` | Opens an address of the recipe's origins. |
| `click`, `check`, `hover {target}` | `check` clicks only when the box or radio is not checked yet. |
| `fill`, `type`, `select {target, value}` | Values are filled in from the inputs, as the person gave them. With `"content": true`, `fill` and `type` say that this text is for readers (a post, a comment, a description): the content check reads it first, see below. |
| `press {key, target?}` | One key. |
| `upload {target, files}` | A file input; the files still come only from the upload allowlist. |
| `waitUntil {until, timeoutMs}` | Waits until a condition holds, or fails and names it. |
| `wait {ms}` | A pause. |
| `if {when, then, else}` | A branch. |
| `repeat {times, until, steps}` | That many rounds; `until` ends it early, and a condition that never holds fails the step. |
| `forEach {in: "inputs.<list>", as, steps}` | Once per item of a list input. Each finished item is written to the journal, so a rerun takes each item once. |
| `read {target, into, property}` | Keeps a value of the page for later steps and for the receipt. |
| `readList {purpose, pack, with, into, expect, onFail}` | Many rows of one purpose of a site pack (see [site packs](plaza.md#site-packs)). |
| `collect {view, purposes, links, sites, words}` | Reads what a person watches with visitors of its own, compares it with the last time and says what is new: the whole of a [ready-made strategy](strategies.md#adding-a-site-or-a-strategy). It is the only step of its phase, which is `read`. |
| `fail {message}` | Stops the run with this message. |

A target is a named target of the recipe's site pack (`"publish button"`), or ways written out
(`{"role": "radio", "name": "…"}`, `label`, `text`, `selector`), tried in order like the pack's. Only "not found" moves
on to the next way; a way that finds an element that stays covered or disabled fails, as Playwright's actionability
checks do, because trying the next way could click something else.

Conditions: `exists`, `visible`, `enabled`, `disabled`, `checked`, `text` (with `equals` or `contains`), `url`, `var`
(a value of the run, such as `inputs.aiGenerated` or `chapter.at`), and `not`, `all`, `any`.

**The content check.** A step with `content` passes its text to the provider of the slot `discriminator.content` (built in: phrases
of generated text, too many hashtags or links; it can also be a language model). What it refuses is not entered, and the
run says which field it was and why; the same text is refused each time, so the way on is another text, not another run.
How short a text may be is for the form to say (`minLength` of the input). No other field is judged, and none is shown to
the check: an amount, a date, a name or a password is typed as given. An optional field left empty in a row of a list is
entered as empty text, or as its `default`.

Placeholders: `{{inputs.title}}`, `{{vars.moderation}}`, `{{chapter.title}}` inside a `forEach` named `chapter`. A value
that is one placeholder keeps its type, so a list of files stays a list. Filters: `basename`, `lower`, `trim`,
`map:<field>` and `join:"<separator>"`, as in `{{inputs.chapters|map:title|join:" / "}}`. There is no expression
language and no `evaluate`: a recipe is data.

## How a run goes

1. The inputs are checked against the schema, every problem named at once; nothing runs on a refusal.
2. **The same work continues.** A key is made of the recipe id, its version, the profile and the inputs (secrets only by
   their hash). A run of the same key that stopped (failed, stopped, gated, interrupted) is continued from its last
   checkpoint. One that finished an irreversible phase is not repeated unless a person asks for it again on purpose.
   A schedule that only reads is the exception: each of its runs is a reading of its own (see Schedules below).
3. **The profile is held** for the whole run. Between two phases a tab may sit unused while an upload is processed;
   idle reclaim and memory parking leave its browser open until the run ends (lease `recipe_run`).
   The run has a tab of its own. It is closed at the end, unless somebody has something to do there: when a run that acts
   stopped short of its work, and when a reading that somebody started was not let past, such as at a captcha. Then the
   receipt names the site and the page (`stands`). What is solved there counts, because the run goes on in that tab; it
   is closed when the work is done, or when the same work is started once more. Nobody is there for the clock, so a
   reading of a schedule leaves no tab.
4. For each phase: `prepare` opens its page, the checks read the page back, the gate is applied, and then its steps run
   within its budget. Its end is the checkpoint.
   A person can give a run more time than its phases have, for a list that is longer than the author had in mind:
   `limitMinutes` of the run or of its schedule (`--limit-minutes`). The phase at work then uses what the phases after it
   leave over, and when the time is up the run is `interrupted`: the next one goes on with the rest.
5. **Before an irreversible phase the intent is written to disk.** If Waymark ends during it, the rerun knows the phase
   may have taken effect. With `alreadyDone` it looks (opens the page, waits a moment for the condition): it had
   happened, so the phase is marked done; it had not, so it runs. Without `alreadyDone` the run stops as `needs_look`
   and says "may already have happened, look first"; a person continues it saying whether it happened.
6. **Checks** compare each field with what the run entered. A difference stops the run before the phase, with the field,
   the expected value, the value on the page and a screenshot. Correcting the page and running again continues there.

Every write goes to the run's journal (`recipes/runs/<run>.json` beside the plaza folder, in the state registry as
`recipe-runs`). It is the checkpoint, the record of intents and the receipt: status, phases with their durations, checks,
values kept, screenshots, rows read, and what a person can do next. Secret inputs are kept as `[secret]` and are asked
for again when a run continues; a value read from the page that equals a secret is not kept either.

Errors say what happened, whether anything took effect and the next step, e.g. "Target "declaration dialog" of
site.studio.example 1.0.0 is not on this page: none of its 2 ways matched. Nothing was done on the page in this step".

### What we took, and what we left out

| From | Taken | Left out |
|---|---|---|
| Temporal | A durable history that a rerun replays instead of redoing; activities that must be idempotent, or looked at before they are repeated (`alreadyDone`); the intent recorded before the side effect. | Automatic retries with backoff: a retried click can publish twice. A rerun of the run is the retry, and it continues from the checkpoint. Workers on other machines. |
| GitHub Actions | Named steps (our phases) with their own time limit; a run that stops at a protected environment until a person approves it (our gate). | A YAML expression language, parallel jobs and matrices. |
| Playwright | Expectations that wait until they hold or time out (`waitUntil`, checks); locators by role and accessible name first, tried in order; actionability (a covered or disabled element is waited for, never clicked through). | Arbitrary code in steps. |

## Running and scheduling

The same requests reach the same service (`src/ecosystem/recipes/service.ts`) from the console, the command line and
an agent:

```bash
waymark recipes list --site studio --effect publish
waymark recipes show studio.publish-video          # its form, phases with their effects, permissions, recent runs
waymark recipes install studio.publish-video       # with the permissions it asks for
waymark recipes run studio.publish-video --input video=/uploads/trip.mp4 --input title="Three days" \
  --input 'chapters=[{"at":0,"title":"Arrival"}]'   # waits, printing each phase, and ends at the draft
waymark recipes resume <run> --grant publish       # the person allows publishing for this run; it goes on from the gate
waymark recipes schedule studio.publish-video --inputs trip.json --when "every day 09:00" --grant publish   # --covers any: whatever is put in later
waymark recipes allow <schedule>                    # shows what was changed since, asks, and lets the waiting run go on; without a grant only that run
waymark recipes resume <run> --phase upload --happened yes   # after "may already have happened"
waymark recipes schedule creators.works-tracker --inputs creators.json --every 6h
waymark recipes runs --recipe studio.publish-video # receipts
waymark recipes save-script refund --keep order --value reason="Arrived broken"
```

`waymark recipes run` waits for the end. It first says where the result will be, because the run goes on when the command
is cut off. `recipes run --no-wait` and `waymark schedules run <id>` answer at once with `resultCommand` and
`checkAfterSeconds`: look again after that time and not before. Completion time depends on the workload. A completed
schedule with a recipe receipt gives a `receiptCommand` in `waymark schedules runs <id>`. `waymark recipes runs --run <run>`
takes the number of the schedule's run as well as that of the recipe's, also while the run goes on. The schedule id itself
identifies the plan. A run that failed before a recipe started has no receipt. `recipes run` and `recipes resume` exit
with 1 when the run failed, was stopped or needs somebody to look first.

`waymark recipes schedule` answers with what was saved: when it runs and by whose clock, what it runs with, how far it
may go, and whether a message can arrive. A strategy says that as its rule ("Watch for 3 times the usual count"), every
other recipe as the fields of its form (`set` with `--json`, `recipeSaid.set` in a list), defaults included. A password
is named and not shown.

| | Console and CLI (a person) | Agent (MCP, or a token) |
|---|---|---|
| Find | Automations page; `recipes list`, `show` | `plugins {"action": "plaza_search"}` lists recipes with how to run each; `plugins {"action": "inspect", "name": …}` shows its form |
| Install | Install button; `recipes install` | `plugins {"action": "plaza_propose"}`: waits for a person |
| Run | Run button, `recipes run` | `schedules {"action": "run", "plan": {"recipe": {"id", "inputs"}, "profile"}}` runs it once now and answers with the receipt (or the run id after 50 s); `schedules {"action": "run_result", "run": …}` reads it later |
| Effects above draft | A grant for this run or this schedule | Never gives one. Its own runs stop at the draft, and so do the runs of a schedule that wait for a person's look ([below](#what-a-grant-for-a-schedule-covers)) |
| Schedule | Schedule button, `recipes schedule` | `schedules create` with `plan.recipe`; read and draft only |

No MCP tool was added and no tool's schema changed: recipes are reached through `plugins` and `schedules`, whose `plan`
already takes any plan.

**Schedules** are recipe, version, inputs, profile and time, saved in the one schedule store and run by the one
scheduler, its pacer and its two workers; they are on the Schedules page with the other plans. Recipes that read with
visitors of their own (the [strategies](strategies.md)) have places of their own, as many as `collecting.atOnce`. A
schedule of a recipe that only reads goes on with a new version of it, unless the first number changed. Every
other one is pinned to the version it was made for: after an update it says so and waits to be edited, because a grant
is for what a person has looked at. A recipe that goes beyond `draft` is turned on only with a person's grant for that
schedule (`recipe.grant`: effect, who, when, what it covers), shown on the schedule and taken away in its form or with
`waymark recipes ungrant`, which also turns the schedule off. An agent can turn such a schedule off, take the grant away
and change its name and times. It cannot give a grant, widen one, turn the schedule on (nor by restoring it from the
trash: it comes back turned off), or put another recipe or another version under the grant. It can change the inputs and
the account, and what then happens is up to what the grant covers. **A missed run of a recipe that publishes, deletes or pays is never
made up for**: it runs within five minutes of its time or not at all, and the run record says why. Read and draft
recipes are made up for within six hours, like other plans.

### What a grant for a schedule covers

Whoever allows a schedule to publish, delete or pay is asked one question: if an agent changes the content or the account
later, do you want to see it first?

- **Yes** (`covers: "content"`, the default). The grant is for what the person had before them. Waymark keeps the inputs,
  the account, and the size and time of each file named there, and compares them at every run. Where something differs,
  and where an agent or a program started the run out of its turn, the run stops at the draft (`status: interrupted`,
  `code: GATED`, with the reasons in `held`). What comes after it [waits too](#effects-and-grants).
- **No** (`covers: "any"`): whatever is put in. It is meant for schedules whose content changes every day, or comes from
  another schedule or a new file.

What waits is on Home, on the schedule and, where a chat or phone is set up, in a message with a link: who changed it,
what it was and what it is. One press on the schedule allows what stands there now, and lets the run that waits go on
from its draft; nothing before is repeated. It is refused if the schedule has changed again since the page was drawn. In
a terminal: `waymark recipes allow <schedule>`. A person who changes the inputs in the form has seen them. An agent on the
command line is known as one when it says so, as those that Waymark recognises do; a program that does not say whose it is
is no person either.

Grants given before Waymark asked this go on as they are and cover whatever is put in. The schedule says so under
**Allowed up to**, with a button that narrows it.

| What changes | A grant for "this content" |
|---|---|
| Inputs or account, by an agent, over MCP or HTTP, with or without a token | Sees it: the run stops at the draft |
| A run that an agent or a program starts, also by starting the schedule before this one | Sees it |
| Content filled in from the run before (`{{before.summary}}`) or files that arrive (`{{files}}`) | Sees it: each time is something nobody has seen, so each time waits and is allowed by itself |
| A file that an input of the type file names, or a script added by its path, under the same name | Sees it by size and time of the last change, once, when the run begins |
| The run of another schedule that began at its time, or a file that arrives and is not sent | Does not count as a change: the content is what the person saw |
| The times of the schedule | Not covered. The same work is published once however often it runs, unless it is a script |
| What lies in a folder, or behind a path or address in a plain text field | Not seen. A script that chooses its content itself publishes what it chooses |
| Who is signed in to the account, and what the site itself shows or changes | Not seen |
| A backup that is restored | Brings back the grants of its day with the content each was for, those taken away since included. Restoring takes the person's own command with Waymark stopped |
| A program that edits Waymark's files, or that says it is the person's console | Not seen. Whoever has your whole user account has this too; a token of its own keeps an agent to its rights |

The receipt says who allowed it (`grantedBy`), who set the run off (`startedBy`) and who had changed the content last if
that was no person (`filledBy`), whatever the grant covers. The ledger has the same in `schedule.save`, `schedule.run`
and `recipe.run`. The command line counts as the person's: what is allowed there with `--grant` holds, and an agent that
says who it is leaves its name on it.

**A scheduled reading begins anew at each of its times**, because a reading belongs to its day, and it takes the entries
of its lists in turn: first those that no run has read, then the one read longest ago. With ten creators and time
for six, each of them is read at least every other day. When its time is over, it breaks off or somebody stops it, the
run hands over the rows it has and says how many entries are left (`more: true`); the next one begins with these. It is a
failed run only if it read nothing at all. An entry at which a run broke off waits until the others have been read, or
one that never works would keep them from being read for good.

**Pacing.** A recipe's visits go through the schedules' pacer: one visitor per site at a time, the person-like pause
between pages, and the rests a site asked for. A run a person starts comes without the gap, like a schedule run by hand;
an agent's and a schedule's keep to the gaps and limits.

**Receipts** have the status, each phase with its effect and duration, the checks with expected and actual values, the
values the recipe keeps, screenshots (`/api/recipes/runs/<run>/screenshots/<file>`), rows read and, for lists, a count
per site. Secrets are never in a recipe (a recipe with a secret in it is refused like any) or a receipt.

**Save as recipe.** A saved script (docs/scripts.md) becomes a recipe of one phase: the inputs the person keeps are its
form, the others get fixed values, and what a recipe cannot repeat (a ref of one page, a drag, a scroll) is listed. It is
kept in `recipes/local/` beside the plaza and installed at once, because the person made it.

## The automations page

Console → **Automations** (`#/automations`) is the page for a person who has never read this file:

- **Ready-made strategies** come first ([strategies.md](strategies.md)): what each tells, **Set up…**, and under it what was
  set up, when it runs and what it said last. What was just started stays on top with what came of it.
- **The name of an automation opens the page of its own** (`#/automations?open=<id>`): when it runs, with a switch for each
  schedule of it, the last result with its table and files, and every run, whoever or whatever began it. Its schedules are
  those of the **Schedules** page: what is changed in one place shows in the other at once.
- Filter by site and by how far a recipe goes (`read` … `pay`). Each card shows what it does, its sites, whether it
  needs a sign-in, its phases with the effect of each, and, for a recipe beyond draft, that it stops at the draft unless
  the run or the schedule is allowed more.
- **Install…** lists the permissions in plain words (pages it opens, acting on pages, uploads) and the phases before
  anything is installed. **Update to vX…** shows what changes (new permissions, changed settings) and says whether existing
  schedules go on with the new version or have to be edited once; **Roll back** goes back to the version before.
- **Run…** and **Schedule…** open a form drawn from the recipe's inputs: text, multi-line text, file paths (which must
  be in a folder allowed for uploads), secrets (used for that run only), choices, numbers, yes/no, a list one per line
  and a list of rows with add and remove. The account is chosen when there is more than one. For a recipe beyond draft
  the form has one box, "allow it to publish this time" (or for this schedule, where a missed run is not made up for),
  which is off by default. For a schedule it then asks whether later changes by an agent are to be shown first. A schedule that is saved without it is turned off, and the page says so. After a mistake the
  form comes back with everything that was typed.
- A card and its form are those of the version that is installed, also while an update is on offer. **Edit** on the
  Schedules page opens the same form, and saves the schedule for the version that is installed now, with what the person
  allows it there. That is the one edit that a schedule needs after an update.
- **Running** shows each phase (done, now, waiting) and what it is doing now, refreshed while it runs, with **Stop**.
- **Run history** has every run with its status in plain words and the next step: "Allow publish and continue" at the
  gate, "It already happened" / "It didn't happen, continue" after an interrupted irreversible phase, **Handle it** where
  a captcha stands (the page itself at the computer, its live picture on a phone), "Continue" after a stop or a failure,
  and **Receipt** for the phases, the read-back checks with their screenshots, the values kept and the rows read.

The page is `src/app/shell/console-recipes.js` with `src/web/recipeCss.ts`; it only calls `/api/recipes` and, for update
and roll back, `/api/plaza`. `tests/recipes_console_e2e.ts` drives it against the offline back office on a phone (390×844,
touch) and a desktop (1440×900) in Chinese and English, and fails on anything outside the window, a target under 44 px, a
script error, or Chinese left on the English page. `tests/recipe_schedule_console_e2e.ts` does the same for the form of a
schedule.

## The creator works tracker

`creators.works-tracker` ships with Waymark (`src/core/plaza/recipes/creators.works-tracker.json`). It only reads: its
one phase is `read`, so it runs at once and on a schedule without any grant.

- **Input**: `creators`, a list as long as you like (`site`: `bilibili.com` or `douyin.com`, `creatorId`, `creatorName`,
  optional `group`). Its phase has 30 minutes; for hundreds of creators give it more with `--limit-minutes`, or let the next
  run go on where this one stopped. On the automations page that is a list of rows with add and remove; on the command line
  `waymark recipes run creators.works-tracker --inputs creators.json`, and `waymark recipes schedule … --every 6h` for
  a schedule.
- **Reading**: for each creator, a `readList` of the purpose `creator.works` in the pack of that creator's site
  (`"pack": "{{creator.site}}"`). The pack gives the routes in order, where the rows are (`rows.state`: a dotted path
  into the rendered page's state; `rows.response` and `rows.path`: the page's own response while it loads, which
  Waymark listens to and never requests), which rows to keep (`keepWhen`) and how to read each field. The recipe holds
  no code; the driver evaluates nothing but a dotted path. The newest 100 works of a creator are read (`max` of the step).
- **Routes and refusals**: a route that the pack has off, or that `robots.txt` disallows, is skipped and named in the
  receipt. A route the site refuses (`refusals[].match`, scope `surface`) gives way to the next route, and the receipt
  says which route was refused and which one read. A refusal for the whole site, or a captcha, rests the site in the
  schedules' pacer: the other creators of that site are reported as refused in this run, without being opened, and
  later visits by any schedule keep away until the rest is over. The other sites go on.
- **Checks**: at least one work, publish times that read as times, and not every counter empty. A creator that fails
  is reported by name with the route and the reason, and nothing is written for it. A search by name that finds works,
  none with the creator's id, is reported as "the name may have changed", not as "no works".
- **Missing counters stay missing.** A field the site does not show (Douyin's views, or counters a list leaves out) is
  `null` in the rows, never 0.
- **Progress and resume**: each creator is marked done in the run's journal when its list is read or reported, so a
  stopped or crashed run started again goes on with the next creator and reads none twice. A run of a schedule that is
  out of time keeps what it has read, and the next one begins with the creators that are left.
- **Pacing**: every page goes through the schedules' pacer (one visitor per site at a time, the person-like pause
  between pages, a site's rests and limits); a run a person starts skips only the gap between runs.
- **Output**: one row per work and visit in the run's `rows.jsonl` (`site`, `item`, `route`, `readAt`, and the pack's
  fields), so growth between two visits can be computed. The receipt counts due / read / failed / refused / works per
  site, the routes used, the missed creators and the date of the newest work (signed-out lists can run days behind).

When a site changes its page, a new version of its site pack repairs the tracker; the recipe stays as it is
(`tests/creator_tracker.test.ts` simulates such a change).

## Sharing recipes

Waymark reads bundled recipes, folders in `ecosystem.plazaFolders` and `recipes/local/`.
If you share a folder through Git, review and pull changes yourself. Waymark shows the
difference when it offers an update.

## Testing a recipe

The [offline back office](../tests/fixtures/recipes/studioBackOffice.ts) lets you reproduce common failures.
[Runner tests](../tests/recipe_runner.test.ts) show how to handle them.

1. The browser closed as idle between two steps: the run holds the profile.
2. The declaration dialog has no `role=dialog`: the pack's target has a second way, by its class.
3. The radio's text is covered by its label: the pack finds the radio by role and name; the text way times out.
4. and 5. "Add chapter" is disabled while the playhead is on a chapter: the recipe sets the playhead first and clicks only
   when the button is enabled, which also makes a rerun skip a chapter that is there already.

The platform's own chapter text is caught by the read-back before publishing.
