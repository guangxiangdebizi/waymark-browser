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
recreate an expired MCP transport. Direct HTTP registrations are unchanged.

## Clients registered at an address

An MCP client keeps the address it was registered with. When no Waymark answers there any more, the client says no more
than `ECONNREFUSED`. `waymark doctor` finds these registrations by itself, one row per port:

- the user's files of Claude Code, Codex, Cursor, VS Code, WorkBuddy, Claude Desktop, Qwen Code, Gemini CLI, Kiro,
  Antigravity, Zed, Copilot CLI, OpenCode, Windsurf, Kimi Code CLI, Qoder CLI and LM Studio. For OpenCode, `opencode.jsonc` takes precedence over `opencode.json`.
  Waymark also checks `.mcp.json`,
  `.cursor/mcp.json`, `.vscode/mcp.json` and `.codex/config.toml` in the current folder, the folders above it and every
  folder Claude Code has worked in;
- of these files only Waymark's entries: those named after it, those that start `waymark mcp --url`, and those whose
  address is or was a Waymark's. Headers, tokens and other servers are never kept or printed;
- each address is compared with the Waymarks of this computer by build and process. Where none answers, doctor names the
  files, what runs instead, and the command that repairs it.

`waymark clients` prints the same as a list. `waymark clients repair --to 9561` changes the port in the entries whose
address reaches no Waymark; `--from 9510` those of that port, also while a Waymark still answers there. Nothing else in the
file changes, comments included, a copy is kept beside it, and a port without a Waymark is refused. `--mcp-endpoint
http://127.0.0.1:9510/mcp` lets doctor compare one given endpoint. With `WAYMARK_HOME` set, doctor reads no client file.

No other command changes a client's file. The ones that start or move Waymark say who reaches nobody or is left behind:
`waymark start`, `rollout_windows.py admit` and `rollback`, `upgrade_windows.py` and `update_fleet.py`. In the
console, **Connected agents** shows a client that is registered elsewhere as not connected and moves it when you press the button.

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

When the deployer has closed a generation, `routing.retire(home, port)` records it and
prunes its pins; `choose()` never routes to a retired port again, and a session pinned to
it starts on the current generation. `promote` prunes pins of retired ports that an older
CLI wrote, and a port promoted again is a route again. For ledgers from before retirement
was recorded, `routing.prune_dead(home, alive)` retires every non-current pinned port whose
listener is gone. The current generation cannot be retired.

## Automatic updates between jobs (Windows)

This opt-in feature needs a Waymark CLI and managed instances with strict restart support.
Versions through 0.41.1 need a one-time upgrade of both the CLI and the app first. The installer, unregistered
`waymark setup` directories, source checkouts, and other Python environments are not enrolled.
One Windows task runs as the signed-in user for the selected Waymark home.
It never manages Windows Firewall rules. If Windows requires a new desktop application's
network permission, resolve it locally before resuming the update.

```powershell
waymark update check
waymark update enable
waymark update status
waymark update disable
```

- **Settings → Help** in the console and `instance` with `action: "updates"` for an AI show the same policy and
  last result. Turning updates on or off stays with a person at a terminal: neither a page nor an AI can do it.
- `check` reads public release metadata and compares it to the CLI, without installing.
  `status` reads local policy, scheduler registration and the last per-port results. A `note` says
  when no check can run, such as after the Python that the task starts was removed.
- `enable` checks for Node.js, confirms the active GitHub login and verifies the current
  stable manifest online before registering the task. It does not download the app.
  A failed preflight leaves any existing task and policy unchanged.
  The first scheduled check is due in one minute, then every six hours
  by default. Use `waymark update enable --hours 12` to change the interval. Missed runs
  catch up when Windows can run the task. Use the same `--home DIR` for a non-default home.
- For project instances with dedicated external data, specify each port when enabling,
  e.g. `waymark update enable --include-data 9525 --include-data 9541`. Each enable replaces
  the selection. Only registered state and the browser profile are backed up, not the rest
  of the project. A changed path needs fresh enrollment. Unknown, shared or linked roots
  are refused. An external browser that would need to remain open delays that switch.
- `disable` removes the task and prevents further background checks. A switch already past
  the quit request finishes or recovers. `waymark update run` requests a single pass now.

Use Node and an authenticated GitHub CLI supporting [attestation verification](https://cli.github.com/manual/gh_attestation_verify).
Sign in with `gh auth login --hostname github.com` as the Windows user who runs Waymark.
Make sure the tools and login are available outside the current terminal, too.
The worker accepts only a [published stable release](https://docs.github.com/en/rest/releases/releases#get-the-latest-release).
It checks the manifest against the repository, release workflow, tag and commit, verifies
the source ZIP, builds a separate copy, and checks that the release is still current. Its
dependencies come from a release on the computer that has the same ones. When none has, npm
installs them from the lock file of the verified release, which holds a hash for each, and
`updates/packages.log` keeps what npm said. Missing proof, packages that cannot be had or a
failed build stop the update before any live switch, and the next check tries again.

One instance at a time, the worker verifies process and profile ownership, rehearses startup,
then rechecks work and unsaved input. A stopped or busy instance waits for another pass;
it is never force-closed. `waiting` in the status says since when, and `waymark doctor` names one
that has not been idle at any check for a week. A backup that does not fit on the disk stops the update before the instance does.
Once an instance has agreed to close, the worker waits as long as that takes, because nobody else starts it again.
A new release that does not get ready is ended, and a post-start state mismatch triggers recovery with the old build.
The result for the port says which version runs afterwards, or that none does.
An interrupted or failed activation puts that release on hold. Inspect the affected port,
the backup, `waymark doctor` and the startup record before `waymark update run --retry`.
Do not use retry to suppress a failed state comparison. A retry lifts the hold until something
fails again, so an instance that is busy at that moment is updated by a later check. A newer stable release is considered
automatically. Keep old releases and backups until the installation is verified.

### What updates leave behind

Each update puts a release of some 600 MB beside the ones before and copies the data of the instance, without caches.
Nothing of that is removed by itself. `waymark doctor` says how much it is, and one command tidies up:

```powershell
waymark tidy                    # what would go, what stays and why, and how much it frees; removes nothing
waymark tidy --yes              # removes it
waymark tidy --yes --always     # and does the same after every update that succeeded; --never ends that
```

It keeps the newest two releases and, for each instance, the newest three backups that updates made. `--keep-releases` and
`--keep-backups` change the numbers, and `--always` remembers them in `~/.waymark/tidy.json`. However old it is, a release
stays while something needs it ([Removing old releases](#removing-old-releases) says what counts), and so does the one that an
instance ran before its last update. A backup or a folder with another name than updates give is somebody's own and stays. So do
all backups of an instance whose last update failed, until `waymark update run --retry` went through. With `--days N` the
running Waymark also removes its own history older than that ([local data](local-data.md#files)).
The console has the same under **Settings → Storage and sync**.

## One update for the whole machine

```
python scripts/update_fleet.py --to RELEASE_FOLDER                 # plan only
python scripts/update_fleet.py --to RELEASE_FOLDER --apply
python scripts/update_fleet.py --to RELEASE_FOLDER --instance 9525 --instance 9560 --venv C:\work\waymark\venv --apply
```

Before anything else, a plan included, the folder is compared with what the release published
([below](#the-release-folder-is-what-was-published)); a missing or wrong checksum refuses the update.

One command, one table, one row per target, each `updated`, `waiting` (work in progress:
run it again later) or `blocked` with the reason; a plan says `ready` where `--apply`
would update. It takes the same update lock as the other scripts.

- Instances: every managed one (`~/.waymark/instances/<port>/`, the port in `install.json`)
  or those named with `--instance`, each upgraded in place as below. Listeners Waymark did
  not start are not touched.
- Earlier generations in `rollout.sqlite`: one whose `GET /api/restart` lists nothing in
  progress is closed with its own `POST /api/restart/quit`, then retired; one whose listener
  is gone is retired at once; one with work waits. So does one at whose port an MCP client is
  still registered: closed, it would leave that client an address where nobody answers.
- `--venv`: each environment gets the release's CLI wheel and must then import that version.

When the instance that `~/.waymark/install.json` names is upgraded in place, that file and the command line of the Python that
runs the upgrade go along: `waymark start` and `waymark run` start the release it was upgraded to. The result says `starts` and
`commandLine`, with the reason if the command line stayed behind, as one that belongs to all users does. A newer one stays.
Upgrades before 0.38 left both where they were. `waymark doctor` says so and names the command that brings them along:
`python <release>/scripts/start_record.py PORT`.

## Windows side-by-side release

`scripts/rollout_windows.py` is for a managed per-user installation with a
rollout ledger and an existing update lock. Use the same `--tag`, new `--port` and
`--mode desktop|server` throughout. Run `plan`, then stage:

```powershell
python scripts/rollout_windows.py stage --tag v0.40.2 --port 9600 --mode desktop --deps OLD_APP_FOLDER
python scripts/rollout_windows.py stage --archive waymark-0.40.2.zip --port 9600 --mode desktop --deps OLD_APP_FOLDER
```

The first downloads the archive of a public release, the second takes one that lies beside its `SHA256SUMS.txt` and
`build-manifest.json`, as `release_archive.py --release` writes them.
Version, commit and checksum come from these two files; `--version`, `--commit` and `--sha256` given by hand only have to
agree with them. Staging checks the lockfile and copies only dependencies into a fresh build.

Run `start` in the intended Windows session. Desktop mode opens without requesting
focus. Only after `check` verifies the listener, readiness and MCP tool list should
you run `admit`. Check the new CLI and old pins with `waymark rollout --json`.
If the former listener is still ready, `rollback` switches new admissions back
without moving pins or downgrading the CLI. Neither operation terminates a process.
If you cannot establish ownership of a listener or a browser directory, leave it alone.

### The release folder is what was published

`stage` keeps `SHA256SUMS.txt` and `build-manifest.json` in the staged folder under `published/`, with the hash of every file
of the archive and of every file it built from them. `rollout_windows.py start`, `upgrade_windows.py` and `update_fleet.py`
compare the folder with that (`scripts/staged_release.py`) and refuse before anything stops when

- one of the two files is missing or does not match the other, or they describe another version or build;
- a file of the archive or of the build is missing or has another hash; the first one is named.

A folder without `published/`, staged by an older script, is compared with the release itself: the updater downloads the files
of `v<version>` and refuses when it cannot. For a release that is not public, or where GitHub cannot be reached, pass
`--published DIR`: the folder that `release_archive.py --release` wrote, or one with the three files downloaded elsewhere. `node_modules` is copied from an installation of the same lockfile and is not compared.

A build of your own has nothing published that vouches for it. `--allow-unverified` uses it all the same; staging one also
needs `--version`, `--commit` and `--sha256`.

### Removing old releases

```powershell
python scripts/rollout_windows.py prune --keep 2 --dry-run   # what would go, and why the others stay
python scripts/rollout_windows.py prune --keep 2
```

This removes all but the newest two folders in `~/.waymark/releases` and `~/.waymark/rollbacks`. It takes the deploy lock and
needs no release identity. However old it is, a release stays when it is installed or the one the installed release can be
rolled back to; when a Waymark on any port it was ever given answers from it; when any process runs from it; when an
instance under `~/.waymark/instances` starts from it, also a stopped one, or ran it before its last update; when a scheduled
task, a shortcut, a sign-in entry or a script that one of them runs names it; or when the installed command line is in it. A
folder with another name than releases get is left alone. If Windows does not list its processes and scheduled tasks, or a file
that says what is in use cannot be read, nothing is removed.

A release that ran keeps its data in its own folder (`data/`, `config/local.json`, `rollout.json`, `startup.log`): sign-ins and
evidence. `prune` removes the program and leaves these where they are. Delete them yourself once you no longer need them.

Something else outside `~/.waymark` that starts a release, such as a program that calls a script of yours, is seen only while it
runs. Look at the dry run first if you have one.

## Upgrading one instance in place (Windows)

Use this when the port and the sign-ins must stay: scheduled jobs, dedicated profiles, clients with a fixed address.
Side-by-side releases above start with empty data on a new port; this keeps both.

```powershell
python scripts/upgrade_windows.py --port 9563 --to $HOME/.waymark/releases/0.40.2-<commit>           # plan only
python scripts/upgrade_windows.py --port 9563 --to $HOME/.waymark/releases/0.40.2-<commit> --apply
```

`--to` is a folder prepared by `rollout_windows.py stage`. Add `--config FILE` when the instance was started with a config
file kept outside its release; its data folders are then left where they are. Such an instance is often started by a
script that names a release: point that script or task at `~/.waymark/instances/<port>/launch.cmd` once.

1. The new release starts with empty data on a spare port and is closed again. If it does not start, nothing else happens.
2. `GET /api/restart` must list no work in progress. `--force` skips this check and loses that work.
3. The instance closes, its data is copied without caches to `instances/<port>/backups/`, and data still inside a release
   folder moves to `instances/<port>/data/`.
4. The new release starts on the same port. Schedules, profiles, stored identities, the use of stored secrets, the settings
   below and everything counted in step 2 are compared.
5. On any failure the new release is stopped, the data and config go back, and the old release starts again.

Settings that the instance had only as environment variables, such as `WAYMARK_KEY_BACKEND` or `WAYMARK_PYTHON`, are read from
the running process, whatever release it is, and written to `instances/<port>/config.json`:

```json
{ "environment": { "KEY_BACKEND": "file", "PYTHON": "C:\\py\\python.exe" } }
```

From then on they hold however the instance is started; a variable that is set still wins. The plan lists their names under
`environment`, or says that the process could not be read (another account's, without administrator rights).
`src/core/instanceEnvironment.json` says which variables belong to an instance and which to one start only. `HTTPS_PROXY` and
`HTTP_PROXY` of the instance are kept in `launch.cmd`, since profiles without a proxy of their own leave through them. Variables
of the shell that runs the upgrade never reach the instance.

`stage` and `start` need no command line installed. `admit` replaces the one that the Python running the script imports, in a user
folder, a virtual environment or for all users; the last needs an administrator, which it says before anything changes.

Instances older than 0.23 do not say in their API whether they are the desktop app. The process that runs them decides
then (`electron.exe`, or Node with an entry in `dist/app`), and the config's `settingsFile` when Windows does not describe the
process; the plan shows the result as `mode`. A release without a schedules API (0.21) counts as one without schedules.

### Browsers that stay open

A browser that Waymark drives as Chrome, Edge or Chromium does not close for the update, in server mode and in the desktop app. The new release takes it
over: open pages, typed text, running scripts and sign-ins that live in memory are as they were, the tabs keep their ids and
owners, and clients go on in their MCP session. The plan and the result list each browser under `browsers`, as `handed_over` or as
`restarted` with the `reason`. A browser restarts when

- it runs on Electron, Firefox or Camoufox. The tabs of the app's own engine end with its window;
- its profile is a phone: its pages would see the screen of this computer for a moment;
- its proxy runs inside Waymark (the managed pool, or a proxy that asks for a password) and its port is taken, its node is
  gone or its rules have changed;
- the settings of the profile, the browser's version or its program changed;
- a download is running (the plan lists it as work in progress, so waiting helps), or a frame of a page does not finish loading;
- the data moves out of a release folder in the same upgrade, or one of the two releases does not know the handover yet:
  server mode has it since 0.33, the desktop app since 0.44.

The window of the app has the same tabs in the same order afterwards. One that had a window of its own is among them.
Text typed into a tab that stays open is no work in progress. A profile with a Persona stands still from the moment the old
release leaves until the new one presents the Persona again, so no site sees this computer's own values in between. The browser
waits at most five minutes for the new release and then closes the ordinary way; its tabs come back from the saved workspace. If
the upgrade fails, the old release takes the browser back in the same way.

Without the script: `GET /api/restart` answers with `handover.profiles` and `handover.blockers`, and
`POST /api/restart/quit` with `{"handover": true, "seconds": 60}` leaves the browsers open that long. A call that is cut off
ends with `CONNECTION_LOST` and says whether it may have taken effect; Waymark repeats none.

What a restart does not keep otherwise: MCP sessions (clients reconnect), running tasks, and tabs of finished agent tasks on the
desktop. Saved tabs come back unloaded and load when someone opens them. Backups are not deleted automatically.
Started from an administrator's terminal, the script and `waymark update run` give the new release only the rights that the
instance has: Task Scheduler starts it for the signed-in user. An administrator can also upgrade the instance of another signed-in user, for example over SSH: set `USERPROFILE` to that user's profile folder, so that
`~/.waymark` is theirs. The plan names the owner of the running process as `user`, and the new release starts as that user
through Task Scheduler. The user has to stay signed in to the Windows desktop; locked is fine. The rehearsal uses
`~/.waymark/rehearsal-<port>-<id>/` and removes it at the end.

## Windows Firewall and new releases

Windows keys inbound firewall rules by program path, and each release has its own
`electron.exe`, so without a rule Windows asks again after every upgrade, in a topmost
dialog nobody answers during an unattended update. `rollout_windows.py start` and
`upgrade_windows.py --apply` (also through `update_fleet.py`) therefore give the new
desktop release inbound rules in the group `Waymark` before it first starts:

- the decision made for the release it replaces (each protocol and profile, Allow or
  Block) is carried over;
- with none, Block for TCP and UDP. Waymark's control server listens on 127.0.0.1, which
  the firewall does not filter, and answers to traffic the browser sends belong to that
  flow. A WebRTC peer that sends first is refused; this default was not measured with a
  WebRTC page on a Windows host yet;
- rules of the group whose `electron.exe` no longer exists are removed. Rules outside the
  group, such as ones Windows made when someone answered the dialog, are never changed.

Making rules needs an elevated process. Without one the result says `"rules": "not created"`
and why, and the upgrade goes on (Windows may then ask once). `python scripts/windows_firewall.py udp`
lists the non-loopback UDP sockets of Electron and Node with the process type that holds each:
the main process is Waymark's own code (for example the managed pool's checks of `udp://`
resolvers, which use a DNS client bound to `0.0.0.0`), a renderer or the network service is a page
(WebRTC) or the browser. `python scripts/windows_firewall.py prune` removes rules of removed releases.
