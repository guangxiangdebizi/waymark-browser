# Rolling updates: admission and session affinity

Run `waymark rollout --json --session NAME` before and after a side-by-side update.
This reads a consistent snapshot from the existing local ledger. It does not open a
browser, contact an endpoint, record a pin or print session identifiers.

* `currentPort` is the destination of a new unpinned session.
* `sessionPort` is the destination for this session; `sessionPinned` distinguishes
  an existing binding from a preview of a new admission.
* `pinCounts` groups durable CLI/SDK bindings by port. It is not a count of active
  tasks. Zero pins do not prove an instance is disposable.
* `managed: false` means the caller selected an explicit URL, a custom home, or
  has no routing ledger. Do not infer a migration from CLI version alone.

Explicit URLs (including `WAYMARK_URL`) and ports take precedence. A named stdio
bridge (`waymark mcp --session NAME` or `WAYMARK_SESSION`) keeps its listener
across bridge restarts. With a managed route it does not autostart a replacement
at a missing port. Unnamed bridges choose the current listener once at launch.
Existing streams are never transferred. Reconnecting to the same listener does not
recreate an expired MCP transport. Direct HTTP registrations are unchanged;
compare one with `waymark doctor --mcp-endpoint http://127.0.0.1:9510/mcp`.

## Deployment contract

Stage the new executable and its independent browser directory before switching.
Reserve the current listener, every port in the ledger, and any dedicated listeners.
Never reuse a retired port for a different instance. Independently verify the new
process, build, readiness and a read-only operation. Only the deployer should call
`routing.promote(home, new_port, bindings, expected=previous_port)`. The transaction
serializes against new claims and never changes an existing pin. A duplicate
promotion of an already selected target is a no-op. A competing promotion to a
different target with a stale expected port fails. A rollback to a verified live
prior instance uses the same operation and affects only future admissions.

Keep the v0.20 SQLite tables and `routing.key` encoding. Do not inject the old
`routing.apply(args, identity)` call into a release with native routing. For an
installation using a Python package pointer, set the package search path to the
new `cli/src/waymark_browser` folder and retain the new package initializer,
including its lazy exports. Verify both `python -m waymark_browser --version` and
`from waymark_browser import WaymarkClient` in a new process with no source-tree
override. Existing Python processes keep their imported code.

No automatic retirement or expiry is inferred from inactivity. Keep old instances
alive for tabs, profiles, downloads, pending handoffs and explicitly pinned clients.
Use a different session name for independent work after confirmed completion.

## Windows side-by-side release

`scripts/rollout_windows.py` is for a managed per-user installation with a
rollout ledger and an existing update lock. Use the same `--version`, full
`--commit`, trusted archive `--sha256`, new `--port` and `--mode desktop|server`
throughout. Run `plan`, then `stage --archive ZIP --deps OLD_APP_FOLDER` to
check the archive and lockfile and copy only dependencies into a fresh build.
Use the ZIP from `scripts/release_archive.py`, not an installed browser directory.

Run `start` in the intended Windows session. Desktop mode opens without requesting
focus. Only after `check` verifies the listener, readiness and MCP tool list should
you run `admit`. Check the new CLI and old pins with `waymark rollout --json`.
If the former listener is still ready, `rollback` switches new admissions back
without moving pins or downgrading the CLI. Neither operation terminates a process.
If you cannot establish ownership of a listener or a browser directory, leave it alone.
