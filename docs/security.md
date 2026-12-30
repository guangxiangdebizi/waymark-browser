# Local file and history controls

- **Access to the control port.** Web pages are always refused; programs on this computer can be required to show a token with limits. See [access](access.md).
- **Stored secrets.** Proxy logins, pool subscriptions and nodes, session-cookie snapshots and saved sign-ins are sealed with a key the operating system keeps. See [secret store](secret-store.md).
- **Upload.** The `upload` tool reads files on the Waymark host. By default, it allows the user's Downloads, Desktop, Documents and Pictures folders under the home directory, plus `uploads/` next to the Waymark runtime settings file. Waymark creates this staging directory when it starts with the default policy. Set `{"uploads":{"allowedRoots":["D:/shared"]}}` in `config/local.json` or the runtime settings file (normally `data/settings.json`), then restart Waymark. The runtime file takes precedence. An explicit array replaces the defaults; `[]` disables file selection, but still allows clearing an input.
- **Upload exclusions.** Waymark checks canonical paths before it passes them to the browser. A link or Windows junction cannot extend an allowed root. Waymark rejects credential-related directories and names, browser user-data directories, the tokens in `~/.waymark/access`, and everything it keeps for itself ([local data](local-data.md)), such as settings, saved conversations, backups and results of automations, even when they are under an allowed root. Downloads, the staging folder and the files a script left with its run stay available. `UPLOAD_PATH_DENIED` lists the configured roots and settings files without echoing the requested file path. The total size limit still applies.
- **History.** `history` defaults to `scope: "mine"`, including recorded visits to now-closed tabs that belonged to the task at the time of navigation. Older visits without task ownership are not returned in this scope. `scope: "all"` searches all recorded visits in this instance only when `tasks.forbidCrossTask` is off. When it is on, that call returns `TAB_OWNED_BY_OTHER_TASK` and the MCP audit tool also hides other tasks' visit records. The existing local operator console and action ledger remain separate from the `history` tool.
- **PDF.** `pdf` generates a new filename under `downloads.directory` (default `data/downloads`). The tool accepts layout options and a tab, but no output path. The returned path is local to the Waymark host.

## Checking it yourself

Two checks turn the promises on this page into something you can run.

- **`tests/security_posture.test.ts`**, part of `npm test`: a rebound Host and a cross-site Origin get 403, a write
  without JSON gets 415, every answer carries `X-Frame-Options: DENY` and `frame-ancestors 'none'`, every MCP result is
  wrapped in an `UNTRUSTED_PAGE_CONTENT` envelope whose nonce is fresh and cannot be closed by page text, uploads come
  only from the allowed roots (secrets, Waymark's data and links into them are refused), a download the scanner flags
  or cannot check is quarantined, `evaluate` needs its own token scope and is outside the core tools, and desktop
  windows open local files only as explicit HTML previews. Removing a header or loosening one of these checks fails it.
- **`waymark verify [--offline] [--report-dir DIR] [--profiles A,B] [--fingerprint]`**, against a running Waymark:
  doctor, a two-profile cookie and localStorage isolation probe on the offline fixture of `doctor fingerprint`, the
  parts of the posture visible from outside (Host, Origin, JSON, framing, the envelope), and the `demo --auto` takeover
  replay (typed at the `fast` tier on its local page, so the whole run fits in a minute). It writes
  `verify-report.json` and `verify-report.md`. Whatever it could not check, including what only the test suite can see,
  is listed under `not_verified` with the reason, never counted as passed. `--offline` refuses a target that is not
  on this computer; every check talks only to the local Waymark and the pages it serves itself. Exit codes: 0 every
  check passed or was not verified, 1 Waymark is not running (both reports are still written), 2 refused target,
  3 a check failed.
