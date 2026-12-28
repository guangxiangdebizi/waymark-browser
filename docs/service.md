# After the computer restarts

[简体中文](service.zh-CN.md)

A power cut, an update or a crash ends Waymark, and its schedules stand still until somebody starts it.

```bash
waymark service install              # start this computer's instances whenever you sign in
waymark service install --port 9563  # only this one
waymark service status
waymark service remove
```

It makes one entry in Task Scheduler (Windows), launchd (macOS) or systemd (Linux). Half a minute after you sign in it starts the instances one after another; what already runs is left alone. An instance is one that `waymark start` runs, or on Windows one that `scripts/upgrade_windows.py` upgraded. An instance added later is not taken in by itself: `status` names it, and `install` takes all of them.

- **It starts nothing for ever.** An instance that was started three times within an hour is left down. `waymark service status` and `waymark doctor` say so; `waymark service start` tries again.
- **You hear how long it was gone.** After an unexpected end, or after a restart of the computer in which a schedule missed its time, the new start sends one message ([notifications](notifications.md)), shows it on the desktop and writes `instance.resumed` to the ledger. `GET /api/downtime` has the same. The time is right to a minute. Closing Waymark yourself, and upgrades, are only in the ledger.
- **Missed schedules.** Up to six hours late a schedule still runs once; older times are recorded as missed.

## Project instances

If a browser process ends unexpectedly, its tabs keep their numbers and owners. The next read of a tab reloads its address. Submission results stay listed with `notRestored`; close them or open a new tab.

Run `waymark start --port 9701 --new --name Research --data ./project-data --headless` once. It registers the instance and prints its address and MCP endpoint. Without `--data`, data stays in the numbered instance folder. Without `--headless`, a new instance uses the desktop. Repeat with the same options or use `waymark start --port 9701`. A busy port or different data folder cannot replace the registration.

To register a hand-made instance, stop it first and replace `--new` with `--adopt PATH/TO/config.json`. Relative paths in that file start at its folder. Use absolute paths if the old script ran elsewhere. The original file stays in place. On Windows, in-place updates keep the mode and data. Service status lists unselected ports in `available`. `waymark stop --port 9701` closes an instance, also one without a window; it says no and names what is in progress there, unless you add `--force`. To unregister a stopped instance, run `waymark forget --port 9701`; it also removes that service target and prints the data and archived config paths.

## Running without a window

Windows minimisation still uses the native behaviour by default. To test continued painting on a dedicated unlocked Windows desktop, set `TEST_EXCLUSIVE_DESKTOP=1` and run `node scripts/run-e2e.mjs minimised_window` after building. This test minimises **all** windows and then restores them.

Unexpected Electron GPU exits and attached Chromium GPU process replacements appear in the ledger as `gpu.exited`. `waymark doctor` reports repeated events in the past seven days. Chromium does not report an exit code. Set `browser.gpuWatchMs` to change its sampling period (2000 ms by default; 0 turns it off).

On Windows a Waymark that nobody started by hand shows no window: after sign-in, after an update, for a scheduled job. Its pages are drawn as they are in one, and a site sees no difference.

- **To see it**, open Waymark from the start menu, run `waymark start`, press one of its notifications, or open a tab from its console.
- **Closing that window only puts it away**, and the work goes on. **Quit Waymark** in the window's menu ends it, as `waymark stop` does.
- **A Waymark you start yourself** comes with its window and ends when you close it.
- **An update leaves the window as it was**: shown, minimised or none. It never takes the focus. Up to 0.38 every Waymark had a window at all times. After the first update from there one is left: on a computer with several, that of the last one updated.

`WAYMARK_START_WINDOW` sets it for one start: `front`, `behind` (shown, without the focus) or `none`. On macOS and Linux every start has its window, and closing it ends Waymark.

## Before anyone signs in

On Windows and macOS the entry waits for you to sign in. The system opens stored sign-ins and the desktop only for a signed-in user; a browser started before would show every account as signed out. On Linux, `loginctl enable-linger` starts the entries of your user with the computer; use it for a server whose key store does not need you ([secret store](secret-store.md)).

## Several instances on one computer

When more than one Waymark is set up on a computer, the name at the top of the console's side bar opens a list of them: name, port, version, whether each runs, and how many things wait and run there. On a phone the list is under **More**. Pressing one opens its console at the same place. Home has one line when something waits for you in another one. With a single instance none of this is shown.

**On Windows they are one window.** The name beside the logo says which Waymark it shows, and a number there says how much waits for you in the others. Press it for the list: the one you choose takes the place of the one before, which goes on working out of sight, and one that is not running is started. Closing the window puts away the Waymark it shows. One that you started yourself ends with it, and another one of yours that it had covered is there again. The taskbar has one icon for all of them, and the start menu one that opens the Waymark you used last, or one that sent you a notification since. An installed Waymark, and one whose window you pinned, keep an icon of their own.

- **Names.** A port says nothing, so **Give names…** lets you call them what they are for. Every console of the computer shows the names; they are in `~/.waymark/instance-names.json`.
- **Which ones.** Those with a folder under `~/.waymark/instances/`, the one `waymark start` runs, and any that has a name. A Waymark started by hand on another port is not among them: it shows no list and asks nobody, until `POST /api/instances/PORT` gives it a name.
- **What crosses.** The console's own server asks `127.0.0.1:<port>` for its version and two numbers (`GET /api/instances/counts`). No account, address or title goes from one instance to another, and no token is sent.
- **Access.** An instance that requires tokens is shown as "Needs its own sign-in", without numbers.
- **Looking starts nothing.** One that is not running is shown as such. Only the window starts it, with its `launch.cmd`; from a phone or another browser, start it as usual.
- **Starting one.** `waymark start --port 9541` starts the instance of that port, with its own release, settings and data. A person at a terminal gets its window; for an agent or a script it stays away.
- **The window.** They tell each other over the same port when one of them takes it (`POST /api/window/yield`, `POST /api/window/show`; programs of this computer only). Its place is in `~/.waymark/window.json`.

Over HTTP, with the `admin` scope: `GET /api/instances`, and `POST /api/instances/PORT` with `{"name": "…"}`. Instances on other computers are not listed.
