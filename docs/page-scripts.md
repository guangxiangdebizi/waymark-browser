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

While it is off, `evaluate` fails with a message that says so; nothing runs.

## Using it

```bash
waymark eval 3 'document.title'
waymark eval 3 '(() => [...document.links].map(a => a.href))()'
waymark eval 3 --file script.js --timeout 20000     # --file - reads stdin
```

MCP: `evaluate { page, expression, timeoutMs?, maxChars? }`. The expression may be an async function call; its result must be
JSON-serializable and comes back as `result`. Set `maxChars` (`waymark eval --max-chars 400000`) to change the inline
JSON limit (default: the read limit, maximum: 2,000,000 UTF-16 code units). Larger values return
`code: "RESULT_TOO_LARGE"`, `truncated: true`, `limit` and `resultLength` without partial JSON or a saved file.
The script already ran: do not automatically replay an operation with side effects. After `timeoutMs` (default 10 s, at most 30 s) the call fails; the
script may still be running in the page, since a page script cannot be stopped from outside.

## What is recorded

The ledger records an `evaluate` entry with the script's length and hash, the result's length, timing and success or
failure. It never stores the script text or the result. The MCP call accounting keeps only the expression's length.
Results are page data: treat them as untrusted, like `read` output.

## Prefer read and snapshot

`read` (text, `--html`, `--offset`, `--grep`) and `snapshot` cover most needs without scripts, and they work even when
page scripts are off.
