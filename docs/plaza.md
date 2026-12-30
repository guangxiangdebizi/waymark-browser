# The plaza: one package format for automations, providers and site packs

The plaza installs what Waymark does for a site or a job without building it into the browser. Three kinds of package share one format, one registry and one trust model:

| Kind | Answers | Its section | Runs |
|---|---|---|---|
| `automation` | What job should be done? | `automation`: steps (`workflow` or `batch` format), tracks, guardrails, an optional code module; or a `recipe` with inputs, phases, checks and effects ([recipes.md](recipes.md)) | When started or scheduled |
| `capability` | How does the browser do this step? | `capability`: slot, provider id, runtime, `dataEgress`, module or command | Whenever the slot is used |
| `site-pack` | What does Waymark know about one site? | `sitePack`: data only ([site packs](plaza.md#site-packs)) | Read by recipes and sign-in checks |

## The manifest

A package is a folder with `waymark-package.json`, or a `<name>.waymark.json` beside its files. Every manifest has `kind`, `id`, `version` (major.minor.patch), `description`, optional `name`, `author`, `minWaymark`, `words` (its texts in other languages), the `files` it carries and the `permissions` it asks for. The schema is `src/core/plaza/manifest.ts`.

Permissions are one grant each: `read`, `write`, `upload`, `code`, `egress:remote`, `origin:<https://host>` and `slot:<name>`. Waymark adds what a package needs whatever it declares: `code` for a module or command, its slot, `egress:remote` for a remote provider, `read`/`write` for an automation's effects.

The package hash is sha256 over the manifest (key order ignored) and every file it carries. One changed byte changes it.

## Sources

1. **Built in**: the site packs, the example providers in `examples/plugins/*.waymark.json` and the example workflows.
2. **Imported as they are**: saved step sequences (`script.<name>`; a read-only one is also a schedule recipe) and workflow plugins (`workflow.<id>`). Their steps, tracks, guardrails and modules are carried unchanged.
3. **Local folders**: `ecosystem.plazaFolders` in the settings file. If you share a folder through Git, update your checkout yourself. Put `* -text` into its `.gitattributes`: Git for Windows may otherwise change line ends, and a package with files of its own then has another hash there.

4. **Your own**: `recipes/local/` beside the plaza folder, where recipes saved from a script go.

A public index stays out until packages are signed and reviewed. Listing a source never runs its code.

### Limits for packages from somebody else

A package runs with your sign-ins, so one that somebody else wrote is held to limits: how long a phase may hold a profile
(30 minutes, 20 phases), how often a loop goes round (20), how many rows a list takes (2,000), how many permissions, sites
and files you have to look through (40, 20, 50), how long a manifest is (512 KB) and a few more. They are one table,
`src/core/plaza/foreignLimits.ts`, each with its reason. A package beyond one is not offered; the list of skipped packages
says which limit, and why it is there. They are no settings.

What you made on this computer has none of them: saved step sequences, and everything in `recipes/local/`. To use a
larger package of somebody else, read it and put a copy of its folder there. From then on it counts as yours.

## Install, update, rollback

- **Only a person installs.** An agent can search and propose over MCP (`plugins` actions `plaza_search` and `plaza_propose`); the proposal waits in the console until a person approves or declines it. The HTTP API refuses changes from a caller with an access token.
- **Grant.** An install names the permissions it grants. Anything the package needs that was not granted stops the install, and nothing is written.
- **Trust.** A package with code also needs its exact hash trusted. Installed packages are copied to `plaza/packages/<id>/` beside the audit folder; when the copy's bytes stop matching the trusted hash, Waymark refuses to run or load it and says how to trust it again or roll back.
- **Update with a diff.** `GET /api/plaza/packages/<id>/diff` lists changed fields, added and removed permissions and changed files. An update is an install of the new version: the grant and trust are asked again, and the installed version becomes the one to roll back to.
- **Rollback** goes back to the version before, with its grants and trust. Rolling back again goes forward.

Everything is in `plaza/registry.json` (installed packages, grants, hashes, previous versions, pending requests) and `plaza/active.json` (which plaza provider fills which slot). Both are in the state registry, so an upgrade copies and counts them.

## One runner

Workflow plugins and plaza automations run in the same runner (`src/ecosystem/runner.ts`); a recipe's phases, checkpoints and gate are its recipe part (`src/ecosystem/recipes/`, [recipes.md](recipes.md)), and each act of a recipe passes this runner's write guardrails and risk check (`guardWrite`, `guardAfter`). The read track never writes and uses the anonymous pool; writes use the persistent profile under its hourly cap, and the texts of a workflow pass the content check (of a recipe only those it calls `content`); every step is checked for a challenge, a lost sign-in or a risk state that trips the profile's breaker; steps are spaced like a person's. `PluginRuntime` is the old entry point and hands its steps to this runner. An agent runs an automation a person installed with the `plugins` tool, `{"action": "run", "name": "<package id>"}`; a person runs it from the console.

## Capabilities in the settings

Recipes (automations of format `recipe`) have a page of their own, **Automations** (`#/automations`, [docs/recipes.md](recipes.md#the-automations-page)).

Console → **Settings → How it acts** (`#/settings?section=acting`; `#/capabilities` still leads to all of it) has a line for each slot with a choice, and one line for all the steps with a single way of doing them. A slot opened shows the provider in use, the built-in providers and the plaza providers for it, with version, runtime (Node.js, Python, external process), where data goes, and where the package comes from. A slot that is not on its built-in provider is marked and leads back to it. Where synced accounts are kept (`sync.storage`) stands under **Storage and sync**.

What ships with Waymark is told in the language of the page (`PROVIDERS` in `src/app/shell/console-plaza.js`); a package from a folder shows the words of its manifest.

- **Before installing**, the install dialog lists every permission in words, the hash of any code, and for a provider with `dataEgress: "remote"` its `egressNote`. A remote provider is never made active by installing it.
- **Try it** calls the installed provider on a fixed local sample with no page (a pointer path, a pacing delay, an idle plan, a content score, a risk verdict) and shows what it answered and how long it took (`src/capabilities/tryout.ts`).
- **Use** makes it the slot's provider at once, without a restart; `plaza/active.json` keeps the choice, and the provider is loaded again at the next start.
- **Update** shows the diff first; **Roll back** goes to the version before and keeps the slot; **Remove** first puts the built-in provider back if the package was in use.
- **A crashing provider** does not break the step: the built-in provider of the slot answers in its place, the failure goes to the ledger (`plaza.provider_failed`), and the slot shows which package failed and why.
- `policy.safety` and `discriminator.risk` stay the owner's: an agent cannot change them (`plugins set_slot` refuses, and the plaza API refuses callers with an access token).
- Pending installs that agents proposed are listed at the top, with what they need, to approve or decline.
- Browser engines and browser extensions keep their own pages.

### Cards from packages

A package can add cards here as data (`ui` in its manifest, schema `src/core/plaza/uiSlots.ts`): a read-only metric bound to a local GET endpoint (`/api/...`), a settings form whose answers Waymark keeps for the package (`POST /api/plaza/packages/<id>/settings`), or a link to a console route (`#/...`). The console builds them from DOM text nodes (`src/app/shell/console-slots.js`), so markup in a card is shown as text and runs nothing under `script-src 'self'`.

### What we took from VS Code and Raycast

Checked against their documentation on 2026-12-23 ([VS Code Extension Marketplace](https://code.visualstudio.com/docs/configure/extensions/extension-marketplace), [Raycast security](https://developers.raycast.com/information/security), [Raycast preferences](https://developers.raycast.com/api-reference/preferences)).

| | VS Code | Raycast | Waymark capabilities |
|---|---|---|---|
| Unit | Extension, with feature contributions listed on its page | Extension with commands | Provider for one slot; they are listed by slot, because a slot has exactly one active provider |
| Before install | Publisher trust dialog for third-party publishers; signature verified; extensions have VS Code's own permissions | Open-source review in the store repository; no further sandbox | Each permission in words, code hash, remote egress named; nothing active by itself |
| Older version | **Install Another Version** | — | **Roll back** to the version before, keeping grants and the slot |
| Disable | Globally or per workspace, then restart the extension host | — | **Use** another provider, no restart |
| Settings | Contributed settings | Preferences declared in the manifest, a setup form asks for required ones | Settings cards declared as data, drawn by the console |
| Runtime problems | Extension host reports | — | Fallback to the built-in provider, the failure shown on the slot |

Taken: VS Code's "install another version" (as rollback) and its trust prompt (as hash-pinned trust that is asked again on every change); Raycast's manifest-declared preferences rendered by the host (as settings cards). Not taken: auto-update (an update here always shows its diff and waits for a person) and a public store (no signing or review yet).

## Site packs

A site pack is what Waymark knows about one site, as data: no code, nothing it would run. The core reads it with
the same generic primitives it uses everywhere, so a redesign is repaired by a new version of the pack, from the plaza
or a folder, without a Waymark release. The packs that ship with Waymark are in
[`src/core/plaza/packs/`](../src/core/plaza/packs/), one JSON file per site.

| Field of `sitePack` | What it holds |
|---|---|
| `origins` | Sites the pack's routes and targets are for. A recipe that uses the pack may open these; installing asks for them, and for those of `hosts` and `short`, as `origin:` permissions. |
| `names`, `hosts`, `short` | What people call the site, by language; the hosts that are the site, for somebody who pastes a link; the hosts of its short links, which are opened once to see where they lead. |
| `addresses` | Which link is what: `match`, a pattern for the address without its scheme; the `purpose` it stands for; `inputs`, made of the parts that matched (`"$1"`); `label`, what a person calls it. The first that matches counts. |
| `access` | `language`: what the browser of a [strategy](strategies.md) asks this site for. `prefer`, `avoid`: countries of exits. `money`: how a shop writes the currency of its own country, by host (`{"amazon.com": "$"}`): a price in another one, which it shows to visitors from elsewhere, is taken only when no exit gives this one. |
| `visit` | What whoever comes to the site has to know, where it has a rule of its own. `at`: which addresses it is about, a pattern for what follows `https://`. `onePage`: an account may have one page of it open, and why, as a sentence; a second one is refused with `SITE_ONE_PAGE`, which names the tab that is there. `signIn`: the addresses at which the site asks for a sign-in; an agent that lands there hears that it is one, and that only the person can do it. `note`: said once to each task that comes to the site. |
| `doors` | Pages that stand before the site, such as a question about cookies or a button "Continue shopping": `at`, a pattern for their address, and `press`, the button that allows the least. One stands there when its button does, so it may have the address of the page behind it. |
| `lastVerified`, `verifiedAs` | When the pack was last checked, and how (signed in or out, region). Routes carry their own. |
| `signIn` | The sign-in probe, in the shape of `auth.recipes` ([auth-status.md](auth-status.md)). `note` says what the answer is based on. |
| `targets` | Named things a recipe acts on (`"publish button"`), each with ordered ways to find it: `role` with `name`, `label`, `text`, `selector`. |
| `pageNotes` | What a recipe can rely on about the pages, e.g. "'add chapter' is disabled while the playhead is on a chapter". |
| `purposes.<name>.routes[]` | Where one kind of data can be read, in order of preference: page type (`surface`), address template (`open`, with `{input}` placeholders), where the rows are (`rows`), `keepWhen`, `note`, `lastVerified`, `verifiedAs`, `robots` and `enabled`. Further: `fields` where they differ from those of the purpose, `about` (what the page says of whom the rows are of), `or` (other places on the same page), `also` (other routes of the purpose that are read with this one, by their `id`: a site may keep what an account published in several lists; their address may name a field of `about`, and what both have goes by the second), `warm` (a page to open first), `scroll` (screens down), `when` (only for inputs that look so). |
| `purposes.<name>.routes[].rows` | One place: `state` (a path from `window`), `response` (the page's own answer from an address that begins so), `script` (JSON in these elements), `feed` (the page is RSS or Atom: `items`, with the texts of their elements by name and what stands in attributes as `name@attribute`), `each` (elements of the page) or `text` (all it says, as Markdown without the menus). In data, `path` leads to the list, and `find` takes every object that has these names, wherever it is. |
| `purposes.<name>.expect`, `one` | What an answer has to have before it counts as read: `minRows`, `counters`, `times`. `one`: the page is about one thing, and others beside it are not it. |
| `purposes.<name>.fields` | The read schema: field, source path and unit, e.g. `"published": "pubdate (unix s)"`; `null` when the site does not show it; a list of paths takes the first that is there. Units: `count` (120,000 written in Chinese units of ten thousand, 3.4K), `number`, `price`, `currency`, `stock`, `share`, `unix s`, `unix ms`, `time`, `time +8`, `ago`, `mm:ss`, `ms`, `html`, `text` (with its lines), `true`, `false`, and `x id`, `tiktok id` for the time in a number of a post. What is made of an `ago` keeps how exact it is beside it (`publishedTo`: `day`, `month`, `year`), and is shown no more exactly than that. |
| `extractions` | Values that `read` takes from the site's pages, by name: `each`, `fields`, `key`, `whole` and the `layout` they were last right with ([extract.md](extract.md#saved-by-name)). |
| `refusals` | Answers that mean the site refused, and whether the visit ends for that page type or the whole site. `match` says it so that a recipe can tell: a `selector` on the page, words in the title (`titleContains`), the `codes` of the JSON the rows come from, or the HTTP `status`. |
| `fixture` | Offline examples the tests read: probe answers signed in and out, and one row per purpose. |

**robots.txt is part of a route.** Each route says what `robots.txt` says about it (`allowed`, `disallowed`,
`unreadable`, `unchecked`) and when that was checked. A disallowed route is off unless the pack turns it on, and the
reason is shown with it. A second route is for pages the site serves normally; it is not a way around a captcha.
`"enabled": "visitors"` turns a route on for the visitors of a [strategy](strategies.md) alone, which keep no sign-ins;
`readList` in a person's account leaves it out and says so.

The built-in packs do that for the routes that the ready-made strategies need and that were read on the day in
`lastVerified`, where `robots.txt` asks crawlers to stay away: Bilibili (works of a creator, popular), Instagram,
Threads, Google News, the search of YouTube, and Zhihu. A strategy opens one page for each thing a person watches, at the
pace of a person, and follows no links. Whoever does not want that leaves these sites out of the form, or puts a pack
with `"enabled": false` in a plaza folder.

**Named targets.** A workflow step can name a target instead of a selector:

```json
{ "kind": "automation", "id": "studio.publish", "version": "1.0.0", "description": "Publishes the open draft.",
  "automation": { "format": "workflow", "effects": "write", "pack": "site.studio.example",
    "steps": [ { "track": "write", "kind": "navigate", "url": "https://studio.example/new" },
               { "track": "write", "kind": "act", "actKind": "click", "target": "publish button" } ] } }
```

The ways are tried in order, and the first that matches is used; the step's trace names the pack, its version and which
way matched. Before the first step runs, every named target is looked up: a pack that is not there, or a target it does
not name, stops the run with nothing done. When no way matches on the page, the step fails at once with
`TARGET_NOT_FOUND`, naming the target, the pack and its version, and saying that nothing was done, instead of waiting out
a timeout. Fixing it is a pack update: every recipe that names the target is repaired together.

**What agents save.** `read {as}` keeps an extraction in a pack for the site, `own.<host>` (`src/ecosystem/plaza/extractions.ts`). It
is listed like a package from a folder and its extractions count at once; nothing else in it would, until a person installs it.

**Sign-in probes.** auth_status reads the built-in recipes from the built-in packs, in the same order and with the same
values as before. When a person installs a newer version of a site pack, its probe takes the built-in one's place at
once; rolling back or removing the pack brings the previous one back. Recipes in `auth.recipes` still win over both.

**Updating a built-in pack.** Put the newer version in a plaza folder (`ecosystem.plazaFolders`); a newer version from a
later source replaces the older one in the list, and installing it shows the diff like any update. What a person has
installed from a folder stays in force until they update or remove it: a Waymark that ships a higher number offers it as
an update and does not put it in place of theirs. Only a copy of a pack that came with Waymark gives way to a newer one
that ships. When an installed pack cannot be read, the built-in one is used where there is one; otherwise the run
that needs it stops and says what is wrong with the package. The bilibili.com and douyin.com packs include routes for the
[creator works tracker](recipes.md#the-creator-works-tracker). On bilibili.com the tracker first searches by name,
newest first. It uses the creator page when only the address is known.
