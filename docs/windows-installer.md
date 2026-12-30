# The Windows installer

[简体中文](windows-installer.zh-CN.md)

`Waymark-Setup-<version>.exe` is one file with everything in it: no Node, no Python, no administrator. A double-click installs Waymark for the signed-in user, puts an icon on the desktop and in the start menu, and opens it, in the language of the system. The installer itself speaks the nine languages of the interface.

| | |
|---|---|
| Program | `%LOCALAPPDATA%\Programs\Waymark\app-<version>` |
| Settings and data | `%LOCALAPPDATA%\Waymark`: `config.json`, made at the first start, and `data` ([what is in it](local-data.md)) |
| Address | the first free port from 9510, written into `config.json`; it stays the same from then on |
| Reading text captchas | needs a Python with `ddddocr`, which is not part of it; everything else works without |

**A newer version** is installed the same way, over the running one. It is copied first while the old one goes on; then the old one is asked to close, the icons move to the new one, and it opens. Sign-ins, settings, schedules and the port stay. An installer that is ended before that leaves the old version as it was. An older version does not replace a newer one.

Before switching, Setup checks the running copy for unfinished work. Chrome, Edge and Chromium stay open, and the new version takes them over with their tabs, what is typed in them and their sessions, from 0.44 on. Tabs of Waymark's own engine close and come back unloaded. If work would be lost, retry after it finishes, explicitly interrupt it, or cancel. A version without restart support needs confirmation. Silent setup returns 4 rather than interrupting work. With `/NORUN` no browser is handed over. Setup does not check any update feed; the console [says when there is a newer version](local-data.md#the-question-for-a-newer-version).

With the CLI installed, `waymark service install --port N` includes an installed copy after its first start. `waymark service status` shows it. At sign-in the service resolves the installed name again so a new release needs no new entry.

**To remove it**, use *Installed apps* in Windows. Sign-ins, settings and records stay unless you tick them there.

The installer is not signed. SmartScreen therefore warns (*More info*, then *Run anyway*), and Smart App Control on new Windows 11 computers refuses it without a way to continue.

## If File Explorer opens Waymark

Older builds could mistake a Windows Shell shortcut with no file target for a link to Waymark. Update the affected installation first. From the fixed source checkout, run `./scripts/repair_explorer_shortcuts.ps1` in PowerShell as the affected Windows user. The default check changes nothing.

If the result says `Would repair`, review the paths and run `./scripts/repair_explorer_shortcuts.ps1 -Repair` to restore those shortcuts. The script saves a verified backup in `%LOCALAPPDATA%` and uses this computer's default Windows profile as the source. It does not reset the taskbar, create missing pins or restart Explorer. A `Skipped` link does not match the known damage and is left alone.

## Building it

```bash
npm ci && npm run build
npm run installer                              # from this checkout
npm run installer -- <release folder> --out X  # from a release that is built
```

The result is `dist-installer/Waymark-Setup-<version>.exe`, and `Waymark-Setup-<version>.files.txt` beside it lists the SHA-256 and path of every file in it. From a checkout, only files that git knows go in, so a configuration you tried out stays with you. The NSIS compiler comes with electron-builder, which downloads it once and checks it; `ELECTRON_BUILDER_NSIS_DIR` names one that is there. It has about 120 MB and takes some minutes; `--quick` packs faster and larger, for tests.

`--packs <folder>` puts [site packs](plaza.md#site-packs) of your own into it, one JSON file each: for a site only your people use, or one whose rules they have to keep to. The program reads them from `site-packs/` beside it, like those that ship with Waymark. They go along when a later version without packs of its own is installed over it, or an update replaces it.

Left out are packages for development, source maps, type definitions and documentation. The executable gets Waymark's name, version and icon, so Windows says "Waymark" and not "Electron".

| Option of the installer | |
|---|---|
| `/S` | no window |
| `/NORUN` | do not open Waymark afterwards |
| `/D=<folder>` | where the program goes; the last option, without quotes |
| `/DATA=<folder>` | where settings and data are |
| `/NAME=<name>` | another installation beside this one, with its own folders, icons and entry in *Installed apps* |
| `/DOWNGRADE` | install although a newer version is there; it may refuse data in a newer form |

The uninstaller takes `/S`, and `/DELETEDATA` to remove settings and data as well. Exit codes are at the top of `installer/waymark.nsi`.

`npm run test:installer` installs, updates, interrupts and removes a copy under a name of its own (`WAYMARK_INSTALLER`, and `WAYMARK_INSTALLER_NEXT` for a later version).

## Why it is built like this

- **A folder for each version.** Windows does not let go of a folder while anything runs from it, so replacing one in place can fail half-way. The version before is removed when nothing holds it, by the installer or by the next start.
- **The file is still called `electron.exe`**, in the place where it is in every release. The upgrade scripts, the firewall rules and the process checks find it there; only what Windows displays has changed.
- **Icons are looked after by the app** (`src/app/windowsShortcuts.ts`). A pinned one would otherwise name the folder of a version that is gone. Before the first notification Electron also makes an icon in the start menu when it finds none it likes, and that one opens an empty window.
- **Windows Firewall** keeps its rules by the path of the program. After an update it may ask again, once, when a page uses WebRTC. A rule needs an administrator, which this installer does without ([firewall rules](rollout-routing.md#windows-firewall-and-new-releases)).
- **Loose files, no archive.** Windows Defender looks at each new file when it is first opened. Loading about 3,000 of them for the first time took 13 to 41 s, one after the other, and 0.8 s from then on. An archive needs 0.7 s, but whatever other programs read from the disk would have to stay outside it: the Python helper, the clipboard programs, plugins. The installer opens all files once, 32 at a time, which takes 4 to 6 s while its window still shows that it works.
