# Downloads

Agents can download a file they can name: an explicit `http`/`https` address, or a link on the page they have a ref
for. Downloaded files are untrusted input (docs/requirements.md, section 5): Waymark keeps them apart, never opens or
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

## How a file is fetched

- **Only what was asked for.** One `http`/`https` address, or the `href` of the link the ref points at, resolved
  against the tab's page. `blob:` and `data:` addresses exist only inside the page and are refused, as are addresses
  with a user name or password and Waymark's own server. A button that builds a file in the page has no address: find
  the file's address (`read --html`) and download that.
- **The page runs nothing.** Waymark fetches the file itself, sending the tab's cookies for that address (HttpOnly
  included; on a redirect, the cookies of the site redirected to, never the first site's), the browser's user agent,
  and the page as referrer. The page does not navigate, no tab opens, no click happens.
- **Not through the browser's proxy.** The request goes from Waymark directly, not through proxy settings the browser
  may use. A site the browser reaches only through a proxy cannot be downloaded this way.
- **Limits.** At most 50 MB and 60 s unless the owner sets otherwise; a call can ask for less (`maxBytes`, `timeoutMs`,
  at most 300 s) but never more (neither size nor time). A declared size over the limit is refused before anything is written; a file that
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
`executable`, and `download.delete` when one is removed. It never records file content or cookies. Downloads are kept
until deleted (`waymark downloads delete ID`, or remove the folder).
