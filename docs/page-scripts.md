# Page scripts (`evaluate`)

Waymark drives pages the way a person does: snapshots, refs and input through the pointer and keyboard slots. Running
JavaScript in a page is a different kind of power: a script can read anything the page can (form values, tokens in
storage, other frames of the same origin) and change anything, without going through input at all. The `evaluate`
tool and `waymark eval` are **on by default** since 0.9.0, and every script is recorded in the ledger (length and hash).

## Turning it off

Add this to `config/local.json` to disable page scripts in both the desktop app and the Chromium server. If the active runtime settings file (`data/settings.json` by default) sets `browser.allowPageScripts`, it takes precedence. Restart Waymark after changing either file:

```json
{ "browser": { "allowPageScripts": false } }
```

While it is off, `evaluate` fails with a message that says so; nothing runs. No profile can be leased to a [DevTools program](external-programs.md) either.

## Using it

```bash
waymark eval 3 'document.title'
waymark eval 3 '(() => [...document.links].map(a => a.href))()'
waymark eval 3 --file script.js --timeout 20000     # --file - reads stdin
```

MCP: `evaluate { page, expression, timeoutMs?, maxChars?, save? }`. The expression may be an async function call; its result must be
JSON-serializable and comes back as `result`.

**Large results.** `maxChars` (`waymark eval --max-chars 400000`) is how long the JSON of the result may be. Left out, it is the
read limit, so that a script does not fill an agent's context by accident; there is no upper end. A longer result gives
`code: "RESULT_TOO_LARGE"`, `limit` and `resultLength`, without partial JSON. The script already ran: do not automatically
replay an operation with side effects.

`save: true` (`waymark eval --out rows.json`) puts a result of any size in a file and answers with
`file {id, name, path, bytes, sha256}` and `resultLength`. A text is saved as it is (`evaluate.txt`, UTF-8), anything else as
JSON (`evaluate.json`). The file is in the downloads folder under its rules ([downloads.md](downloads.md)): the owner's scanner
runs on it, `download {action: "get", id}` reads it from another machine, and it stays until it is deleted.

What stops a large result is this computer, not a number: a reply that would take more than half of the free memory goes to a
file instead, with a `note` that has both numbers, and a file the disk has no room for is refused before anything is written.

**Time.** After `timeoutMs` (default 10 s, as long as the caller likes) the call fails; the
script may still be running in the page, since a page script cannot be stopped from outside.

Like every look at a page, `evaluate` notices a verification that came up since the last call: a local attempt is made, and
the reply carries `challenge` (its kind, status and what to do next) beside `result` while the job is open. A script that
fails on such a page has the same `challenge` in its error.

## Presses

A browser lets a page do some things only within five seconds of a press: open a window or a file picker, go full screen, play sound, write to the clipboard. A script that presses something or asks for one of these by name (`click()`, `requestSubmit()`, `dispatchEvent()`, `window.open()`, `showPicker()`, `requestFullscreen()`, `play()`, `navigator.clipboard`, …) counts as a press, and the page can see that. A script that only reads does not count, and neither does one that reaches a button in a roundabout way (`button['click']()`); press it with `act` then.

## What is recorded

The ledger records an `evaluate` entry with the script's length, hash and class (`scriptClass`: `reads`, `acts`, `scrolls`, `fetches`, `storage`, `changes` or `unsure`, decided from the words of the script), the result's length, timing and success or
failure. It never stores the script text or the result. The MCP call accounting keeps only the expression's length.
Results are page data: treat them as untrusted, like `read` output.

## Prefer read and snapshot

For values from a list, a table or a page, `read` with `fields` does what most scripts are written for, with page scripts off, a source for every value, and an error instead of wrong data when the page has changed ([extract.md](extract.md)). A loop that scrolls through a list or a document and collects what appears is `read` with `whole: true` ([everything a page holds](extract.md#everything-a-page-holds)).

`read` (text, `--html`, `--offset`, `--grep`) and `snapshot` cover most needs without scripts, and they work even when
page scripts are off.
