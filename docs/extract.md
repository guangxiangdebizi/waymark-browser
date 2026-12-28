# Values from a page: `read` with `fields`

To take the same few values from every item of a list, from each row of a table or from one page, ask `read` for `fields`. No script runs in the page, so it works with `browser.allowPageScripts` off, nothing in the page changes, and every value says which element it came from.

```json
{ "page": 3, "each": "li.result", "fields": { "title": "h3", "link": "a@href", "price": { "selector": ".price", "optional": true } } }
```

```json
{ "count": 2, "layout": "8c1f0a.*51d2.u9e01.n77b3",
  "items": [
    { "ref": "e14", "values": { "title": "Kettle", "link": "https://shop.example/p/1", "price": "€19.90" }, "from": { "title": "e15", "link": "e16", "price": "e17" } },
    { "ref": "e18", "values": { "title": "Lamp", "link": "https://shop.example/p/4", "price": null }, "from": { "title": "e19", "link": "e20" }, "missing": { "price": "nothing matches" } }
  ], "missing": { "price": 1 } }
```

## What to ask for

`each` finds what repeats: a CSS selector, or `{selector, role, name, text}`. Without `each` the page itself is the one item. Items that are not shown are left out, and so is the header row of a table. When the page has no such item, the frames on show are looked through.

| A field | Takes |
|---|---|
| `"h3"` | The text of the first `h3` in the item, on one line, as shown |
| `"a@href"`, `"@data-id"` | An attribute, of the first link or of the item itself. Addresses come complete |
| `"[name=see]:checked@value"` | What a radio button or a box stands for. Without `@value`, or with `@checked`, whether it is ticked: `true` or `false` |
| `"."` | All text of the item |
| `{"role": "button", "name": "buy"}` | The element with that role and accessible name; `text` finds the innermost element with that text |
| `{"column": "Price"}` | The cell under that header, where `each` is the rows of a table. Cells that span rows count in each of them |
| `"all": true` | Every match, as a list |
| `"optional": true` | The field may be missing in all items |

An item inside another item keeps its own values: the author of a reply is not also the author of the comment above it. The value of a form field is read as well, except where a snapshot would hide it.

## What is not there

A value that is not there is `null`, and `missing` says why: `nothing matches`, `hidden`, `no text`, `no attribute href`, `the row has no cell in that column`, `one cell spans several columns`. Nothing is taken from a neighbour. `firstOfSeveral` counts the items where a field had more than one value and the first was taken; `skipped` counts items without any of the fields, such as advertisements.

## Lists that hold only what is in view

Many lists, tables and grids have only the rows in view in the document and give their elements to other rows while you scroll. `whole: true` goes through such a list from its beginning to its end, and puts the page back:

```json
{ "page": 3, "each": "[role=row]", "fields": { "name": { "column": "Name" }, "total": { "column": "Total" } }, "whole": true }
```

Rows are told apart by where they stand, so equal rows come as often as they are there; a `key` makes one item of all that have the same. Columns that are only there while they are in view are gone to as well: name such a value by its `column`. An item without a `ref` is not on the page any more, because the list has given its element to another one. All the rest is the same as for a text, see [Everything a page holds](#everything-a-page-holds) below.

## Lists that load while you scroll

`scrolls` without `whole` starts where the list stands, scrolls with the wheel up to so many times and stays at the end. `maxItems` (500, with `whole` no limit) is how many items are enough. Both take any number. `key` names the field that tells items apart; without it, an item is the same when its element is, or all its values are. `stopped` says why it ended:

| `stopped` | |
|---|---|
| `end` | At the bottom, and nothing came for 2.5 seconds |
| `maxItems`, `scrolls` | A limit was reached; there may be more |
| `stalled` | The page still scrolls, but three scrolls past the last item brought nothing |
| `moved` | The tab went to another address, or the list was replaced |
| `time` | With `whole`: the time was over |

A button such as "Load more" is not pressed for you. With an [access token](access.md), scrolling needs the `act` scope.

## When the page has changed

Instead of empty or shifted data the call fails with `LAYOUT_CHANGED`, and `reason` says how:

| `reason` | |
|---|---|
| `no_items` | `each` finds nothing |
| `no_field` | A field that is not `optional` is in none of the items |
| `other_place` | You passed the `layout` of an earlier reply, and a value is of another kind, in another tag or under another table header than then |

With the first two, `outcome` and `httpStatus` say what the page is: one that is gone (`unavailable`, 404), a sign-in (`login_wall`), a challenge, or `content`, and only then are the selectors to blame. The message begins with it, so one call is enough to tell a deleted work from a site that was made anew. Values that were found on a page with an error status come with its `httpStatus` too.

`layout` is what makes the last one possible: keep it with your extraction and pass it each time, or save the extraction by name. New class names and wrappers do not matter to it.

## Saved by name

`as` keeps an extraction for the site it was made on. Pass a name along with the fields once, and from then on the name alone:

```json
{ "page": 3, "each": "li.result", "fields": { "title": "h3", "price": ".price" }, "as": "products" }
```

```json
{ "url": "https://shop.example/search?q=lamp", "as": "products" }
```

The first call reads the values and answers with `saved: {name, pack, version}`; one that finds nothing saves nothing. The second one reads the same values on any page of the site and says in `extraction` what it used. `maxItems`, `scrolls`, `whole`, `timeoutMs`, `key` and `layout` can be given along and hold for that call. The `layout` is saved too, so a page that is made differently gives `LAYOUT_CHANGED` with the name and the version. Find the values again and read them with the same `as`: that is the next version. A plain `read` lists the names there are for the site in `extractions`.

What agents save is in a [site pack](plaza.md#site-packs) of its own for each site, `own.<host>`, in `site-packs/` beside the ledger, with the version before beside it. It holds selectors and never values, and it counts at once, as saved scripts do. It is listed with the packages of the plaza (`GET /api/plaza`, or `plugins` with `plaza_search`), where a person can install it, and the folder can be passed on; the console has no page for site packs yet. Installed and built-in site packs can bring `extractions` as well; where a name is in both, the one saved here is used. A workflow step reads by name with `{"kind": "read", "extraction": "products"}`.

## Everything a page holds

`whole` also works without `fields`, for the text of a list, an online document in a frame, a spreadsheet or a feed:

```json
{ "page": 3, "whole": true }
```

A plain `read` or `grep` of such a page says so in its `note`: the page `seems to hold only the text that is in view`. `whole: true` takes the largest part of the page that scrolls, in the page or in a frame on show; a ref or a selector names another one. The reply has the text of the page with everything that part holds in its place, and

| | |
|---|---|
| `whole` | `true`: everything was read. `false`: not everything, and `stopped` or `note` says why |
| `stopped` | `end`, or what ended it before: `scrolls`, `time`, `maxItems`, `moved`, `stalled`, as above |
| `scrolls` | How often the page was scrolled |

- **The end** is where the content stands still at the bottom for 2.5 seconds and no answer the page has asked for is out. It is not a number of steps.
- **A feed without an end** needs one from you: `scrolls`, `timeoutMs` (90,000 unless you say otherwise) or, with fields, `maxItems`.
- **A row of a table or grid** is one line with its cells apart by tabs, also where rows and columns are only there while they are in view.
- **A long text** comes in parts: `leftOut.rest` is the handle for the next one, and the page is not gone through again. `grep` gives only the matching lines, `save: true` puts all of it in a file.
- **The page** is scrolled, nothing is clicked and the pointer stays where it is. Afterwards the same line is at the top as before. What the page has loaded on the way stays loaded. When a person takes over the tab, the reading ends there and nothing is moved any more.
- **The pace.** What is on the computer already is gone through as fast as the page draws it: 5,000 rows in about 40 seconds. After a scroll that made the page ask its server for more, the next one waits for the reaction time of the pacing slot, on pages of the open web.
- What is drawn on a canvas has no text, and `note` says so. Scrollbars that a page has made itself, without scrolling anything, cannot be followed.

`whole` needs the `act` scope, like `scrolls`. In the safety mode `dry-run` nothing is scrolled and `whole` is `false`.

## In the ledger

A read of values is noted with the number of fields, items and missing values, never with the values. An `evaluate` is noted with `scriptClass`, what its script does by the words in it: `reads`, `acts`, `scrolls`, `fetches`, `storage`, `changes` or `unsure`. The script itself is not kept. `scriptsReadOnly` in `stats` is the share that only reads: what `read` could take over. `node scripts/count-page-scripts.mjs <audit folder>` counts the same from the ledgers of one or more instances, with the calls that read by fields, by name and with `whole`.
