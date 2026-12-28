# Downloads

Agents can download a file they can name: an explicit `http`/`https` address, or a link on the page they have a ref
for. A file the page saves by itself, after a click on its own "Download" for instance, is kept as well (below).
Downloaded files are untrusted input (docs/requirements.md, section 5): Waymark keeps them apart, never opens or
runs them, and says plainly when they have not been scanned.

```bash
waymark download 3 e12 --out .                       # the link's address, into this folder under the server's name
waymark download 3 https://example.com/report.pdf --out report.pdf
waymark download 3 /files/data.csv --out - > data.csv  # an address on the tab's site; raw bytes on stdout
waymark downloads                                    # what Waymark saved: id, size, scan result, name
waymark downloads get ID --out .                     # bring a saved file here later
waymark downloads delete ID
```

MCP: `download { page, url | ref, maxBytes?, timeoutMs?, inline? }`; `download { action: "get", id, offset? }` reads
a saved file in 4 MB parts as base64 (so a CLI on another machine gets the bytes); `action: "list"` and `"delete"`.
`inline: true` returns files up to 4 MB in the fetch result.

## Files a page saves

A click can make the page save a file: a link with `download`, an attachment in the same or a new tab or in a hidden
frame, a blob the page has made, a form that posts. Each of them ends in the same list, whichever browser the tab is in,
with its name, its content, the tab it came from and the scanner's verdict. Nothing has to be prepared, and no "Save as"
box opens.

- **The reply says so.** `act` waits up to 2 s for the files it set off and names each in `downloads`: `id`, `name`,
  `status`, `bytes`, `path`. What begins or ends later is named once in the next reply on that tab (`act`, `snapshot`,
  `read`). `batch` has it in the step.
- **`status`** is `running` while the browser is still receiving it, `saved`, `quarantined`, or `not_saved` with the
  reason in `note`. `download {action: "list"}` has all four; `delete` stops one that is running.
- **The file is the browser's own.** Nothing is fetched a second time, so links that work once and forms that post are
  no problem. The limits below are for what a call may ask Waymark to fetch; here only a `downloads.maxBytes` that the
  owner has set holds.
- **`blob:` and `data:`** have no address outside the page. The record has `blob:https://site/...`, or for `data:` only
  the type.
- **`showSaveFilePicker`** asks the browser for a place on the disk instead of saving. Waymark answers it as cancelled,
  because no program can fill in that box, and the reply says so in `fileWindow`.
- **The window says so to a person.** Whoever has the tab before them sees a small card in the corner of the page:
  "report.xlsx saved", with **Show in folder** and **Save as…**, which makes a copy. It goes after 8 seconds unless the
  pointer is on it. A file that takes longer than 1.5 s is said to be arriving; one in quarantine, or one that did not
  arrive in full, is named with a link to the list. Files that come in a tab nobody has on the screen, and those that
  `download` fetches, are not announced.
- In a tab of Waymark's window that is a person's own and in which no agent has worked, the usual "Save as" box asks
  the person where the file goes. So it does for files of Waymark's own pages, such as an exported table.

## In the console

**Tasks → Downloads** has the same list as `waymark downloads`, for a person: name, state, site, size, time, the task a
file came for and its account; with search, filters by state and kind of file, groups, and several deleted at once. It is
there while agents are paused, too.

- **At the computer** a file is shown in its folder, or a copy is saved elsewhere. Showing it needs Waymark's window; a
  Waymark without one offers the copy alone.
- **On a phone** the file is saved to the phone. The folder is on the other computer, so it is not offered.
- **Nothing is opened**, neither by Waymark nor in the console: the file is only ever sent to be saved, whatever its type.
  A quarantined file is named and cannot be taken out; one that did not arrive in full says why.
- **Deleting asks first.** There is no trash for files.

| Address | Scope of a token | |
|---|---|---|
| `GET /api/downloads` | `read` | `{files, tasks, folder}`: the records, the names of their tasks, and whether a folder can be shown |
| `GET /api/downloads/:id/file` | `read` | the file, as an attachment |
| `POST /api/downloads/:id/folder`, `POST /api/downloads/:id/remove` | `admin` | a person's |

A token limited to some profiles gets the files of those profiles and no names of tasks ([access](access.md)). The event
`downloads` of `/api/events` says that the list changed, never what is in it.

## Addresses that turn out to be files

`navigate`, `tabs new` and `read` with a `url` can meet a server that answers with a download (`Content-Disposition:
attachment`). That is an outcome, not a failure: the browser's own copy is cancelled, and Waymark saves the file as
`download` would, with the same folder, limits and scanner (the server sees a second request). The answer has
`outcome: "download"`, `downloadId`, `filename`, `bytes` and the record in `download`. When the file cannot be saved (too
large, refused by the server, a site reached only through a proxy) `download` is `{ "status": "not_saved", "error" }`
instead. Either way the tab keeps the page it had, and the egress health counts the answer as a success.

## How a file is fetched

- **Only what was asked for.** One `http`/`https` address, or the `href` of the link the ref points at, resolved
  against the tab's page. `blob:` and `data:` addresses exist only inside the page and are refused, as are addresses
  with a user name or password and Waymark's own server. A button that builds a file in the page has no address: click
  it, and the file is in the list (above).
- **The page runs nothing.** Waymark fetches the file itself, sending the tab's cookies for that address (HttpOnly
  included; on a redirect, the cookies of the site redirected to, never the first site's), the browser's user agent,
  and the page as referrer. The page does not navigate, no tab opens, no click happens.
- **Not through the browser's proxy.** The request goes from Waymark directly, not through proxy settings the browser
  may use. A site the browser reaches only through a proxy cannot be downloaded this way.
- **Limits.** At most 50 MB and 60 s unless the owner sets otherwise; a call can ask for less (`maxBytes`, `timeoutMs`,
  milliseconds) but never more (neither size nor time); the refusal names the setting. A declared size over the limit is refused before anything is written; a file that
  grows past it, a timeout, or an error status removes what was received. At most 5 redirects.

## Where files go

Each download gets its own folder, `data/downloads/<id>/`, outside the profile and the ledger: the file in `file/`, Waymark's record in `download.json`, a quarantined file in `quarantine/`, so no name a server chooses can overwrite the record. The file name comes from
the server (`Content-Disposition`, including RFC 5987 `filename*`) or the address, and is cleaned: no folders (`../`),
no characters Windows refuses, no reserved names (`CON`, `NUL`, `COM1`...), no direction-override characters that
disguise an extension, no leading or trailing dots and spaces, at most 150 bytes. On macOS and Linux the file is
created owner-read/write only (no execute bit). On Windows it is marked as coming from the internet
(`Zone.Identifier`, zone 3), like browsers do, so SmartScreen and Office Protected View apply if someone opens it.

`executable: true` marks types that run when opened (programs, scripts, installers, shortcuts, disk images, macro
documents). Waymark never opens any download; the flag is there so an agent and a person can see what they have.

## Tables

What a schedule, the statistics or an agent collected can go to someone else as a file: an Excel workbook (`xlsx`), CSV,
Markdown or JSON.

| From | Console | MCP | CLI |
|---|---|---|---|
| Runs of a schedule | **Export** on its card; **Export these rows** on a run | `schedules {action: "runs", id, format}`, `{action: "run_result", id, run, format}` | `waymark schedules runs ID [--run RUN] --format xlsx` |
| Insights | **Export** | `stats {format}` | `waymark stats --format xlsx` |
| Rows an agent collected | | `download {action: "table", title, rows, format}` | `waymark call download` with the same fields |

- The console's button gives the file to the browser, which saves it where it saves every download
  (`GET /api/schedules/:id/runs?format=`, `/api/schedules/:id/runs/:run?format=`, `/api/insights?format=`). MCP and the
  CLI write into the downloads folder and nowhere else, whatever the title says: `../../etc/passwd` becomes a file name.
- **Cells do not run.** Text that would begin a formula (`=`, `+`, `-`, `@`, their full-width forms, tab, line breaks)
  gets an apostrophe in CSV, also behind a `;` for countries where that separates columns. A plain negative number is
  left alone. In a workbook every text is typed as text and stays text when somebody edits the cell; it is not changed.
- `rows` are objects, lists under a first row of names, or single values. When a module returned rows, these are the
  first sheet, with the time they were collected, and the runs are the second. CSV has the first table only; the other
  formats have all of them and a summary. JSON has the English names whatever the language of the interface is.
- Where a module names its columns, a workbook and Markdown show these names, in the order it gives. In its CSV the
  header has the keys of the rows, in their order, because programs find the columns by them. The table of a
  [strategy](strategies.md) is made for people and has names in CSV too.
- One export reads the newest 48 MB of runs; older ones that did not fit are counted in the summary. A text of more than
  32,767 characters is cut in a workbook, because Excel holds no more, and says so.
- CSV has a byte order mark, so that Excel reads Chinese. It cannot say that `00123` is text; use `xlsx` for that.

## Results and page texts

`evaluate` and `read` with `save: true` (`waymark eval --out FILE`, `waymark read --out FILE`) keep a result or a page text of
any length here, with the profile of its tab. A password that was typed through Waymark is replaced in it, as in every reply.

## Scanning

Waymark does not include a malware scanner, and a file nobody scanned is reported as `scan: "not-scanned"`: that says
nothing about whether it is safe. The owner can configure one, run on every file before it is handed out:

```json
{ "downloads": { "scanCommand": ["C:\\Program Files\\Windows Defender\\MpCmdRun.exe", "-Scan", "-ScanType", "3", "-File", "{file}", "-DisableRemediation"] } }
```

```json
{ "downloads": { "scanCommand": ["clamscan", "--no-summary", "{file}"] } }
```

`{file}` is replaced by the file's path (it is appended when absent). Exit code 0 means the scanner found nothing:
`scan: "clean"`. Any other exit code (`"flagged"`), or a scanner that cannot run or does not answer within 120 s
(`"scan-failed"`), moves the file to `data/downloads/<id>/quarantine/` with a `.quarantined` suffix; it is never
handed out (`get` refuses it) and the CLI writes nothing. "clean" means only that this scanner found nothing.

## Settings

In the settings file (`data/electron-settings.json` for the app):

```json
{ "downloads": { "directory": "./data/downloads", "maxBytes": 52428800, "timeoutMs": 60000, "scanCommand": ["..."], "scanTimeoutMs": 120000 } }
```

## People, pauses and the ledger

Downloads follow the same rules as other agent steps: refused while the user has paused automation or a page is in
human takeover; listing and reading saved files are refused while paused too. The ledger records a `download` entry
with the address (credential-like query parameters masked), file name, size, SHA-256, content type, scan result and
`executable`, and `download.delete` when one is removed. A file a page saved has `startedBy: "page"`. It never records file content or cookies. Downloads are kept
until deleted (`waymark downloads delete ID`, or remove the folder).
