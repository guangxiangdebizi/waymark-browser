# Install Waymark on a Mac

[简体中文](macos.zh-CN.md) · [All paths](README.md)

You need no Python, Node.js, Homebrew or Xcode first, and no administrator password. Paste one line, then open Waymark from Applications.

It takes macOS 13 or newer, about 2.5 GB of free space and a network connection. Intel and Apple silicon both work.

## 1. Paste one line

Press **Command+Space**, type "Terminal" and press Return. Paste this line and press Return:

```bash
curl -fsSL https://raw.githubusercontent.com/guangxiangdebizi/waymark-browser/main/installer/install-macos.sh | bash
```

The window goes through `[1/5]` to `[5/5]`. Step 4 is the longest, and a pause of a minute or two is normal. When it says "is installed", it is done and Waymark opens by itself.

<img src="../images/macos/en/installed.png" width="700" alt="The last three lines in Terminal: Waymark is installed, the address for AI apps, opening it now">

If GitHub does not open for you, get [install-macos.sh](../../installer/install-macos.sh) another way. Type `bash` and a space in Terminal, drag the file into the window and press Return. Do not double-click the file.

## 2. Open Waymark

<img src="../images/macos/en/home.png" width="860" alt="The home page of Waymark: 1 the address bar, 2 the menu on the left">

From now on, open **Waymark** in Applications. If it is open already, this brings its window to the front.

<img src="../images/macos/en/applications.png" width="760" alt="The Applications folder in Finder: 1 Applications, 2 the Waymark icon">

To keep it in the Dock, drag the icon there from Applications, or hold Control, click the icon of the running Waymark and choose **Options**, **Keep in Dock**. The menu bar says "Waymark"; up to version 0.43 it said "Electron", the shell that Waymark uses.

Closing the window or pressing **Command+Q** quits Waymark, and its schedules stop with it.

## 3. See how taking over works

Open a new Terminal window and run:

```bash
waymark demo
```

A script fills a mock ticket on your Mac. It submits nothing and needs no sign-in. Follow [the local demo](README.md#run-the-local-demo): click **Take over**, change a field, and see its next write refused.

## 4. Connect your AI

Click **Connect AI** at the left (it is called **Connected agents** once one is connected), search for the app you use, and connect it or copy its configuration. [Connect AI apps](../client-setup.md) says how to check it. **Quit and reopen an AI app that was open while you installed Waymark**, or it does not find the `waymark` command. For the command line tools:

- [Claude Code](macos-claude-code.md)
- [Codex](macos-codex.md)

The address is `http://127.0.0.1:9510/mcp`. If another program uses port 9510, the installer takes a different one and prints it at the end.

## Update and remove

**Update:** save your work, quit Waymark with Command+Q and run the line of step 1 again. Sign-ins, settings and schedules stay.

**Remove:** quit Waymark, drag it from Applications to the Trash, then delete `~/.local/bin/waymark`, the folder `~/.waymark` and the two lines in `~/.zprofile` that say "Written by Waymark". **`~/.waymark` holds your sign-ins, settings and records.** [Back it up](../backup.md) first if you may need them.

## What is installed, and where

| Place | What |
|---|---|
| `~/.waymark/app` | Waymark, with your sign-ins, settings and records ([the list](../local-data.md)) |
| `~/.waymark/tools` | Node.js, Python and uv for Waymark alone. Your own ones are not touched |
| `Waymark.app` in Applications | The program that runs, with its icon. It goes to `Applications` in your home folder when you may not write to the shared one |
| `~/.local/bin/waymark` | The command. If you have one of your own there, it stays |
| One line in `~/.zprofile` | Puts `~/.local/bin` on the PATH, where new Terminal windows and AI apps such as WorkBuddy look for `waymark`. Left out when it is there already |

The script asks the official download servers and a mirror, takes the faster one and goes to the other when it fails. The Node.js and uv it starts are checked against SHA-256 sums written in the script. Read it before you run it: [installer/install-macos.sh](../../installer/install-macos.sh).

| Option | |
|---|---|
| `--version 0.42.1` | This version instead of the newest. By default it takes the newest one it can download. A mirror can be hours behind a release; run it again later to update |
| `--port 9520` | This port |
| `--source global` | Always the official servers; `china` always takes the mirrors |
| `--apps ~/Applications` | The folder for the icon |
| `--no-open` | Do not open Waymark at the end |
| `--no-path` | Leave `~/.zprofile` alone |
| `--wheel FILE` | A `waymark_browser` wheel on this Mac instead of the published version |

With the one-line form, options go at the end: `… | bash -s -- --source global`.

## When something goes wrong

**The window says "Stopped".** The reason follows. Most often the connection broke; run it again and it goes on from there.

**"Waymark is open."** You see this when you update. Quit it with Command+Q, return to Terminal and press Return.

**You double-clicked the script and macOS "could not verify" it.** Click **Done**, not Move to Trash. Run it with `bash` in Terminal as in step 1.

**macOS asks for the password of the "login" keychain.** Waymark encrypts saved sign-ins with a key kept there. After an update macOS may ask once more. Enter the password you unlock this Mac with and choose **Always Allow**.

**"Could not put Waymark.app there."** macOS can keep Terminal from changing programs in Applications. Allow Terminal in System Settings, **Privacy & Security**, **App Management**, then run it again. Or keep the icon in a folder of your own: `--apps ~/Applications`.

**You moved Waymark.app or put it in the Trash by mistake.** `waymark start` then says that it is gone. Put it back, or run step 1 again; sign-ins and records are in `~/.waymark`.

**Nothing happens after you click the icon.** Give it half a minute. When it cannot start, a message says why. You can also run `waymark doctor` or read `~/.waymark/logs/app.log`.

## How this path was checked

| Machine | System | What was checked | Result |
|---|---|---|---|
| Mac mini (Intel), a real one in a company network in China | macOS 15.7.7 | 0.42.1 installed from nothing, opened from its icon, the demo, updated to 0.42.2 | Passed. 185 seconds to install. 190 to update, with accounts, tasks and records in place |
| The same Mac mini | macOS 15.7.7 | The version after 0.43.0, with a program of its own name: installed from nothing, updated from 0.42.2 and over itself | Passed. A sign-in that is kept encrypted was still there after the update |
| GitHub runner (Apple silicon), developer tools moved away | macOS 15.8.3 | Installed from Terminal on the desktop, opened, the demo, closed and opened again, updated in place | Passed |
| GitHub runners (Intel), developer tools moved away | macOS 15.8.3 and 26.7.3 | The same, with a Chinese and an English desktop | Passed |

The date is 2026-12-30. [The same steps run again](../../.github/workflows/macos-install.yml) on GitHub whenever the script changes. Nobody has used it for long on an Apple silicon Mac of their own yet. AI apps were checked this far: the official Claude Code says it is connected, Codex registered the server, and the entry that one-click connect writes for WorkBuddy lists the tools when it is started the way WorkBuddy does. An app that is opened from the Dock finds Waymark with the entries for WorkBuddy and Claude Desktop. No AI finished a job in any of these apps on a Mac.

A few unit tests still fail now and then on macOS. [They are listed in public](https://github.com/guangxiangdebizi/waymark-browser/issues/40).
