# Changelog

Versions 0.11 through 0.40.2 were developed in private and are published together in 0.40.2. Issue numbers such as `#144` in those entries refer to the private tracker.

## v0.46.0 - Check the browser before running it

- Settings > General > Browser mode keeps compatibility patches available alongside an optional local kernel. Choose a default for new accounts or switch one idle account, then restore its previous engine policy without overwriting it.
- Waymark rechecks a supplied kernel's executable before probing and launching it. An engine registered for that purpose is not a fallback reader for other profiles' IndexedDB.
- The repository includes a [Windows research build recipe](kernel/README.md) and a Chromium source patch for dedicated test directories. No custom browser is bundled or enabled by this update.

## v0.45.0 - A browser that is born with its account

**What a site can read**

- **The browser of a new account has the account's time zone, language and mouse from its start, in Chrome, Edge and Chromium.** They were laid over each tab after it had opened, so a page that was leaving, or a tab whose Waymark had crashed or was being updated, named this computer. The browser is now told before it runs, every process it makes says the same, and Waymark asks it after each start whether it took them. Without a window it has the account's screen as well. Accounts you have start as before and keep what their sites know ([profiles](docs/profiles.md)). (#513)
- A computer that nobody sits at, such as a server, no longer tells every site that it has no mouse. This holds for new accounts. (#513)
- A tab that a page opens has Chrome's own functions from its first script, and the last report of a tab that closes names the account's screen. (#512)
- The console limits where it can load resources from, and the desktop app applies DNS rules when a proxy session starts. A file that opens a connection has to say what it reaches and on whose route, or the build stops. See [proxy routing and its limits](docs/proxy.md), including when a restart is needed. (#510)

**Tabs and clicks**

- Waymark starts even if a saved tab belongs to a missing account. It keeps the address in the workspace, tells you which tab it set aside and restores it when the account returns. (#517)
- Opening a web page after a link to a desktop app no longer adds a three-second wait. The click still reports the new tab when its site responds. (#518)

## v0.44.0 - What a site may not see, and updates that keep your browsers

**Security: please upgrade**

- **A site in a tab of the desktop window asks before it gets the camera, the microphone or your location.** Any site had them without a word. You are asked on the tab, once for each site and thing; the account keeps the answer, and takes it back in its pane. The tab of an agent that nobody can see gets a no, and no agent can answer for you. Chrome and Edge accounts always asked. (#477)
- **The icon in the tab strip no longer gives your address away.** The desktop window asked for the icon of a site by itself, past the proxy of the account and in the language of your computer. The tab asks for it now, the way Chrome does; for Chrome and Edge the window takes the one the browser has. Waymark's own pages load nothing from a site any more. (#508)
- **A page can no longer send a form to another site with your sign-in there.** In a tab of the desktop window a form that opens a new tab arrived with cookies that a foreign page must not use. (#479)
- **What you allowed to be published is what is published.** A grant for a schedule now says what it covers: the content you saw, which is the default, or whatever is put in. When an agent changes the text, a file or the account, or starts the run out of turn, it stops at the draft and asks you on Home, on the schedule and on your phone. One press allows it. Receipts and the ledger name the agent. Grants from before go on as they are and can be narrowed. An agent can no longer turn on a schedule that may publish, also not out of the trash ([recipes](docs/recipes.md)). (#476)
- A network share that only an agent has named is not looked into until you allow the place once. Scripts start only Pythons that are on PATH, in the registry, in your own folders or in Program Files. (#483)
- The console and the card of a call for help run nothing but their own files. (#477)

**You and your agents in one browser**

- **The tab you have in front of you in Chrome or Edge stays.** Waymark did not see your own mouse there, so memory pressure, tidying up, a close by filter or `reuseTab` could take the tab away. It now asks the system who is at the window (Windows; on macOS by program). (#489)
- **"I have read the terms" ticks the box.** `click` and `fill` on a tick box, radio button or switch opened a link in its label. They press the control, or a part of the label that belongs to nothing else. (#495)
- **A saved sign-in can be used again at once when nothing was sent,** for example because a box had to be ticked first. It rested for ten minutes. (#495)
- **A frame that crashes costs the frame and not the tab** with what was typed in it. A hover or click whose page goes on at that moment says so. (#474)
- **One frame that hangs no longer hides the text of the others.** Each look names the frames it could not ask, and `noText` does not pass while one is silent. (#478)
- **A link that needs an app says so.** For `intent:`, `mailto:` or the scheme of a shop's app the reply has `appLink` with the address and what to do instead, where it said "sent" before. An agent's click no longer starts a program on your computer; yours does. A page that jumps to an app while it opens is ready at once instead of after eight seconds. (#497)
- A reply says when the site waits for a passkey. (#398)

**Checks and codes**

- **A page that asks for a one-time code is no longer taken for a check** because it says "Security check" or mentions a CAPTCHA, and a check is noticed by what it is made of: without telling names, in components, in more languages, and in a frame beside a form. On 100 made pages of each kind 22 code pages were held up and 49 checks missed; now none ([results](benchmarks/challenge/results)). Pages it has not seen still find mistakes. (#437)
- The local solver for sliders finds a gap that is visible from the start: 297 of 300 made pictures, 0 of 30 before. A `vision` plugin of your own now answers `slide_match` with `box` instead of `target` ([plugins](docs/plugins.md)). (#418)

**Schedules and scripts**

- **Each automation has a page of its own** with its timers, its last result and every run. Click its name. (#481)
- **A run that stops at its draft has not ended.** What comes after it waits; one press allows this run or gives it up. It counted as done and set off the next schedule. (#504)
- "Every Friday at midnight" is asked back instead of guessed. (#483)
- `waymark recipes schedule` says what a schedule runs with, defaults included. Passwords are named and not shown. (#392)
- A script that says why it failed is quoted, also when it ends with an exit code. The output of old programs is read in the code page of the computer. (#500, #483)

**Console and assistant**

- **Each step of a task shows the requests it set off,** the fields that were sent and the first one that was refused, with the site's answer. What the page sent by itself stands apart, and a report without values can be copied ([network record](docs/network-record.md)). (public #79)
- Where AIs may only use their own tabs, the person still reads the whole network record, in the console and with `waymark requests`. An agent reads the requests of its own tabs, the first page of a new tab included, and is told how many more there are and why. (#507)
- **Everybody reads times on their own clock.** Home asks once; **Settings, General, The times you see** changes it. (#481)
- Why a run ended is said in the language of the reader, in messages and files as well. "AI tasks" is now called "Runs". (#481)
- The buttons of a dialog stay in sight in a low window and on a small phone. (#424, #481)
- Assistant: a model that answers the connection test in words keeps its tools; a provider's refusal is shown in its own words; what it asks a yes for is said plainly, with names; long conversations no longer hold up Waymark, and the search is about five times as fast. (#480)

**Storage, speed and updates**

- **See what takes up space, and tidy up.** `waymark tidy` and **Settings, Storage and sync** show old versions, backups of updates, steps, runs and conversations, say what would go and how much that frees, and remove what you choose. Nothing more goes by itself unless you turn it on. Screenshots older than 14 days go once a day and not only at a start. (#482)
- **The console says when there is a newer version,** and how automatic updates stand. It asks GitHub at most once a day, only when somebody looks, and says nothing about your computer. Turn it off in **Settings, Help** or with `waymark update disable` ([local data](docs/local-data.md#the-question-for-a-newer-version)). (#293, #427)
- **An update of the desktop app leaves its Chrome, Edge and Chromium windows open.** What is typed, running pages and sign-ins in memory stay, the window has the same tabs in the same order, and agents keep their session and their task. This works from this version on; the update to it still closes them once. Tabs of Waymark's own engine and profiles that are phones restart. (#496)
- After an update the open pages of an account went on with the screen of the computer until they moved to another address, and ending a Waymark that hangs could leave a browser behind that had come through an update. Both are repaired. (#496)
- An update started from an administrator's terminal gives the new release only the rights the instance had. `waymark start --foreground` and "open" in the console wait for an update that is under way. (#475)
- Faster start with many tasks, watched folders at a twentieth of the processor time, faster settings with many accounts. (#484)

**Mac**

- **Waymark is Waymark in the menu bar, in the Dock and in Applications.** macOS knew the running program as "Electron", with a second icon beside the one that had been clicked. `waymark setup` now gives the program its own bundle, and with `--applications` puts it into Applications, where the installer wants it: the icon you click, the one in the Dock and the program that runs are one and the same. **Keep in Dock** and **Open at Login** work, and a start that fails says why in a window. Saved sign-ins stay as they are.
- **No question about devices on the local network at the first start.** The window looked up names at the router by itself, and macOS asked whether it may find devices there. It leaves that to the system now, as it does on Windows.
- **Closing a browser that ends at that moment is no error any more.** macOS answers "not permitted" for a browser that has ended and was not collected yet. Waymark stopped there, before it had kept the sign-ins that live only as long as the browser runs.
- `installer/install-macos.sh --wheel FILE` installs a build that is not published.

**Pages**

- **Workers and the other tabs of a site keep the time zone and language of the account** when a tab moves on to another site. Until they were loaded again they showed the computer's own. In the desktop window shared and service workers had nothing of the account at all; now they have. (#416)
- **A site in a tab of the desktop window can register its service worker.** The first page of a site waited for it for ever. (#416)
- **A new account names the version of Windows or macOS that the computer has,** and with Chrome in a window nothing has to be replaced for it, so the scripts of its workers ask with their headers in Chrome's own order. Accounts that exist keep what their sites know ([profiles](docs/profiles.md)). (#316)
- **Looking at a page is no press in it.** Pages saw one some 300 ms after Waymark had opened them. Only what you or an agent presses counts now, and an `evaluate` script that presses something itself ([page scripts](docs/page-scripts.md)). (#509)
- **A tab that a page opens has the language of the account from its first script,** also when it goes on to another site. (#509)
- **A tab of the desktop window sends its requests as Chrome does:** the same headers in the same order, for pages, frames, workers and WebSockets, and the client hints a site has asked for. The values stay those of the account. A page that leaves for another site goes on naming the account until its last report. ([profiles](docs/profiles.md)) (#502)
- **A phone profile is on Wi-Fi for every script of a page.** Chrome forgets the connection it was told of whenever a DevTools session of the page ends, so on a computer with a cable a page could read `ethernet` while it loaded. Speed and latency are now the computer's own.
- **A frame of another site that comes during a look is in it.** `snapshot`, `read` and `extract` left it out as one that "did not answer", just when it had arrived.
- **`read` and `grep` say that a page holds only what is in view** also where its text had to be waited for. They looked for that before the text was there.

## v0.43.0 - Updates that need nobody

**Updates**

- **An automatic update brings the packages it needs.** It copied them from a release that was there and stopped at every version with a newer Electron or another library, 0.42.1 for one. It now looks through all releases on the computer, and installs what is missing from the lock file of the release, checked against its hashes. Without a network the version that runs goes on, `updates/packages.log` says why, and the next check tries again.
- **`waymark doctor` names an instance that updates have not found idle for a week.** `update status` says since when each one waits (`waiting`). When a release does not start on the computer, what it wrote is kept as `rehearsal.log` beside the instance.
- **Site packs beside the program go along** when an update or an installer without packs of its own replaces it. They were gone without a word.
- **The version can be read in the window:** under Settings, Help, and by pointing at the W.

**Mac**

- **Apps that Waymark is connected to find it.** One-click connect wrote the bare name `waymark`, which an app opened from the Dock does not find. On macOS and Linux it now writes the path. An entry whose program is gone is no longer shown as connected, and connecting again repairs it.
- **One line installs Waymark on a Mac.** `installer/install-macos.sh` needs no Python, Node.js, Homebrew or Xcode and no administrator password. It puts an icon in Applications, and running it again updates. It uses the published version, so it works with 0.42.1 and newer.
- The guides for macOS were followed on a real Intel Mac and on Apple silicon. They say what was checked and what was not.
- `claude mcp add` in the quickstart registers Waymark for every folder and not only for the one it was typed in.

## v0.42.3 - A sign-in is a sign-in

Not published on its own: these changes come with 0.43.0.

- **A page that shows a code to scan is no longer taken for a check.** The word for a captcha is in Chinese also the word for the code of a text message, so a sign-in page with the button "sign in with a code" was reported as a challenge that nobody could solve, and agents told people that the site had blocked them. The name of something to press now says what pressing it leads to, and no more.
- **Sites that allow an account one page at a time get one.** Some sign the account out when a second page connects. A [site pack](docs/plaza.md#site-packs) can say so (`visit`): a second page is refused with `SITE_ONE_PAGE` before anything opens, and the answer names the tab that is there.
- **A sign-in that ends is told as one.** Where the pack knows the sign-in page, agents hear that it is the ordinary one, when the site ended the sign-in, and that only the person can do it; `read` answers `login_wall`, and the ledger keeps the moment (`site.signed_out`) with the other pages of the site that were open then.
- **The window you are looking at stays open.** When the computer was short of memory, Waymark closed browsers that no agent had used for a while. It does not see your own mouse in Chrome or Edge, so that could be the window in front of you. The one used last stays now ([memory](docs/memory.md#memory-pressure-across-profiles)).
- `npm run installer -- --packs <folder>` puts site packs of your own into a Windows installer.

## v0.42.2 - File uploads and touch drags on phone profiles

- **Uploads on phone profiles.** A tap on an upload button could be lost when a picture of the page was still being taken, or when it came right after a drag. The picture is finished first, and a drag rests at its end before the finger lifts. Scrolling keeps its pace.

## v0.42.1 - Safer, and done to the end

**Security: please upgrade**

- **Web pages are kept away from the browser's DevTools port.** Waymark drives each browser through a port on this computer. A site that found out its address could connect to it and use every tab, signed-in accounts included. Requests of web pages are refused now. Agents, Playwright, Puppeteer, the command line and Python clients connect as before, also through a tunnel.
- **Nothing that Waymark keeps for itself can be uploaded,** wherever its folder lies. With a copy of Waymark in Documents or on the desktop, an agent could send conversations, backups or the access token to a site.
- A password you give a schedule goes only to the automation and the field you entered it for. A grant to publish, delete or pay stays with the recipe and the version you gave it for.
- "Ask me first" asks before every use of a saved sign-in, also when the page offers it a moment after the click.
- An agent can no longer name files on a network share. One such path could hold up all of Waymark for 21 seconds.
- Text from a page can no longer become an option of a script that runs after another schedule.
- A token limited to some profiles sees the automations of those only, counts as an agent over HTTP as well, and `/readyz` names no profile to a program without a token.
- Passwords are also hidden where a form or a page has written them with other signs, and a provider's key stays hidden for as long as Waymark runs.

**Work that ended half-way**

- **A long form is finished.** Text without a `speed` was typed at the pace of the profile whatever its length, and a call that ran out of its 120 seconds left half a form behind. Typing now takes the first faster pace that fits into the time the call has. A `speed` in the call still holds ([typing](docs/plugins.md#keyboard-provider)).
- **An act comes back when the page or a frame does not.** A page that hangs, crashes or is replaced while it takes an input ends the act with what was sent. It used to hold the call for ever.
- **A return visit no longer hangs for 30 seconds.** On sites that work with a service worker, tidying up could end the worker while it fetched the page of a visit.
- **Tabs opened in a minimised Chrome or Edge can be used, and the window stays away.** About every second new tab brought it to the front, and the others had no size, so nothing in them could be clicked.
- **A browser that ends is noticed at once.** If its connection drops before the system has released its process, calls under way end instead of running into their timeout. A closed tab stays a closed tab.
- `act` with a name that is found only in a frame says in which one. A network report no longer calls a request body readable that it did not keep.
- **Sync over WebDAV** sends a piece again when the server had its file locked.

**Scripts and schedules**

- **Each command of one script is an automation of its own.** Adding `card.py asin` used to replace `card.py trends` without a word.
- `waymark recipes remove` works again.
- **A script starts as its line did,** with short options, words in their order, any folder name, and text in GBK or UTF-16. A module that lies in the script's project is not reported as missing, and no install line is offered for it.
- Scheduled commands open no black windows. A schedule shows why its script failed, the file it left, and whether it waits for its turn. It also waits while the same script is run by hand.
- A script that prints very fast no longer freezes Waymark, and one that runs often no longer pushes out the results of the others. PowerShell and batch scripts keep Chinese and other signs. A file trigger handles every file when hundreds arrive at once.
- A watch that could read nothing says why, page by page.
- When screen and computer have different clocks, Waymark asks once which one counts. Emptying a watched folder with thousands of files no longer stops Waymark for seconds.

**Assistant**

- **It finds the way to your model.** Requests go through the system proxy, and an error says what stands in the way: the key, the model's name, the quota, the network, or a web page in place of an answer. Settings are recognised in more of the forms people paste, and a wrong guess can be corrected where it stands.
- **A conversation survives a bad moment.** An answer that broke off is shown as broken off, one broken call no longer makes the provider refuse the rest, and conversations that were at work when Waymark ended are found again. A long one is cut to size in milliseconds; that used to hold up all of Waymark for up to half a minute.
- **Its question names the control and the page,** your yes holds for that site only, and a text you change in the question is the text that goes. No file of your computer is read for the model before you said yes.
- Its pages stay open for your next sentence, and a sign-in it needs is a card in the chat.

**Updates on Windows**

- **An update that fails half-way brings the old Waymark back.** Setup waits for a Waymark that closes slowly, and takes its copy away again when it cannot go on.
- `waymark start` and agents that start Waymark by themselves wait for an update that has it closed. They used to bring the old version up in between, and the update failed.
- Updates work for accounts whose folder has letters outside English, or an `&`. A staged release can be read by the account that starts it and gets its name only when it is whole.
- `waymark setup` leaves a running Waymark alone and says so. It used to replace the files under it. Run `waymark stop` first.
- Task Scheduler gets the real result of an update check that runs without a console window. A check that went well could look failed.
- `waymark update` says when GitHub refused the request, why a build was refused, and when a scheduled task starts a Python that is gone.

**macOS**

- Diagnostics can compare the graphics card of an Intel Mac, where Metal names the model and no PCI ID. Names that are unknown or fit several models still say that nothing could be compared.
- The browser tests no longer depend on the Mac's own host name, and wait for the first layout before they measure input.

**Console**

- A change shows at once on every open screen. An account has one name on every page. Search finds scripts by name.
- A half filled in form is kept when it is closed by mistake or the page begins anew. Controls are large enough to press on a phone, have names for screen readers, and follow the keyboard.
- Home shows what you ran yourself, without an AI.
- Opening a grouped list or changing its grouping no longer blocks a restart. Unsaved edits still do.

**Speed**

- **Many schedules, many agents.** With 500 schedules, Home is complete after 1.0 instead of 1.5 seconds, and counting them holds up nobody else. Agents at work write the file of their task about a sixteenth as often.

Thanks to [@kadou111](https://github.com/kadou111) for these improvements:

- **Page search and session history.** Searching a long page no longer builds a list of every line. Opening a session skips unrelated dashboard charts and collects its tabs in one pass (#72, #73).
- **Profile sync.** Concurrent uploads of the same piece now wait for one write. If it fails, the piece stays eligible for retry. Small files use smaller read buffers (#74).
- **Network reports.** Reports process one request body at a time and index visits once, while keeping device attribution and counts (#75).
- **Snapshots.** Pending reads and saved files use the same compact JSON record. Unchanged captures share comparison text but keep their own IDs and continuations (#76, #77).

## v0.42.0 - From a script to a scheduled job

- **[Windows updates](docs/rollout-routing.md#automatic-updates-between-jobs-windows).** After a manual upgrade to 0.42.0, registered Windows instances can opt in to verified stable releases. Busy instances wait; a failed switch attempts to restore the previous build. Installer-only installations still update manually.

- **[Add a script](docs/mounting.md).** Drop a file or paste a path, command or source. Review its input form before running it, follow progress, inspect output, and restore a removed automation with its schedules. A script proposed by an agent waits for a person to review it.
- **[Schedules](docs/scheduled-workflows.md).** Preview a sentence in English or Chinese, run once, follow another job, or wait for files to settle. Compare results produced by the same method, see unusual counts and durations, and review cleanup suggestions. A clock jump no longer triggers immediate removal of older results.
- **[Assistant](docs/assistant.md).** Connect a model from the console and use Waymark's MCP tools without a separate client. Review requested actions in the conversation. Provider credentials are stored separately from chat history.
- **Console.** The page adapts to the space left beside the assistant. Help follows recent use across devices connected to this installation. Change it under Settings → General → Page guidance.
- **Reliability.** Active controls survive live updates. Task detail avoids rereading the entire ledger on every step. A moved or replaced page target is checked again before an action. Temporary tabs can be given an idle lifetime.
- **Recovery.** Removing a script no longer discards some schedules when another is busy. An unsuccessful connection test keeps your previous settings. Opening the model picker does not run a generation.

## v0.41.1 - Pages stay open when their picture fails

- **A page stays open when only its picture in Waymark fails.** With Edge or Chrome as the engine, the Waymark window shows each page through a view of its own. When that view crashed, Waymark took it for a crash of the page and closed it a few seconds later, with whatever had been typed. Now the view alone is started again, and the page, its tab and the text in it stay. If the view fails again there is a button to reconnect. The audit records the reason and the exit code.
- **An address that does not open can be tried again.** When the browser ended before it could be reached, or the site did not answer, Home stays with the address and a retry button. Each retry used to leave another error tab in the background, and an older request could take the focus from a newer one.
- **Windows shortcuts.** The installed app now verifies its own launch command before migrating shortcuts. It no longer treats File Explorer's empty target as the Waymark directory. [Check and restore affected Explorer shortcuts](docs/windows-installer.md#if-file-explorer-opens-waymark).

## v0.41.0 - Connect more AI apps

All of these are by [@kadou111](https://github.com/kadou111).

- **Connect more AI apps from the console** ([#67](https://github.com/guangxiangdebizi/waymark-browser/pull/67)). **Connected agents** can write the settings of eleven more apps, among them Gemini CLI, Qwen Code, Kiro, Zed and LM Studio, and prepares an import for QwenWork, Cherry Studio, TRAE, CodeBuddy and Cline. It backs up a file before it changes it, reads it back afterwards, and leaves one alone that it cannot read. A saved setting and an app that is really using Waymark are shown apart. `waymark clients` knows the same apps. See [Connect an AI application](docs/client-setup.md).
- **Insights answers at a glance** ([#66](https://github.com/guangxiangdebizi/waymark-browser/pull/66)). The chart and the latest failures stand at the top. Choose an agent in the chart or the table to see only its work, and open a failure to see the step. Totals, export and full screen follow the same period and agent. The page is about a quarter shorter on a phone.
- **A file you already have is not lost to a failed save** ([#56](https://github.com/guangxiangdebizi/waymark-browser/pull/56)). The command line writes downloads, exports and screenshots to a temporary file first. A save that breaks off leaves the old file as it was, and one that ran at the same time is not overwritten without `--force`.
- **The MCP bridge answers every request** ([#55](https://github.com/guangxiangdebizi/waymark-browser/pull/55)). When a stream ended after a progress message or in the middle of a reply, the client waited for an answer that never came. It is now told that the call may or may not have run.
- **`deadlineAt` counts for the Python client too** ([#54](https://github.com/guangxiangdebizi/waymark-browser/pull/54)). It waited 120 s whatever the call asked for.
- **A named job keeps its tabs across an upgrade** ([#57](https://github.com/guangxiangdebizi/waymark-browser/pull/57)), also when it has no open connection at that moment.
- **What a page still loaded is counted on the visit it belongs to** ([#61](https://github.com/guangxiangdebizi/waymark-browser/pull/61)). An answer that came after the page had moved on was counted on the next visit or not at all.
- **Insights: days and hours follow the time zone of the console** ([#64](https://github.com/guangxiangdebizi/waymark-browser/pull/64)), also in the export, and days with a clock change are whole.
- **Insights: drags count as actions, and two runs are kept apart** ([#65](https://github.com/guangxiangdebizi/waymark-browser/pull/65)). A call of one run could hide a failure of another that had the same short id.
- **A list inside a mixed table stays in one cell** ([#53](https://github.com/guangxiangdebizi/waymark-browser/pull/53)). Its values were spread over columns of other rows.
- **Search shows the newest list** ([#59](https://github.com/guangxiangdebizi/waymark-browser/pull/59)). A slow answer from an earlier opening could replace it.
- **Home on a narrow screen** ([#60](https://github.com/guangxiangdebizi/waymark-browser/pull/60)): a long greeting no longer pushes the tasks that wait for you out of view, and the number of running tasks is said in fewer words.
- **A console that has fallen behind is let go at once** ([#58](https://github.com/guangxiangdebizi/waymark-browser/pull/58)). Events were still written to it until its connection had closed.
- **`waymark run` collects its process also when the process list cannot be read** ([#63](https://github.com/guangxiangdebizi/waymark-browser/pull/63)).
- The command line tests no longer read the settings of the computer they run on ([#62](https://github.com/guangxiangdebizi/waymark-browser/pull/62)).

## v0.40.3 - Sites that did not open again

- **A site with a service worker opens again after you have left it.** Waymark ends a worker that no tab needs. Chrome starts it with the next visit and lets it wait for a word from Waymark, which never came, so the page stayed empty. Found by [@kadou111](https://github.com/kadou111) ([#47](https://github.com/guangxiangdebizi/waymark-browser/pull/47)).
- **A service worker has the time zone of the profile's device** when it starts before a page of its site is there. It had the one of your computer, and a site could compare the two. While a page of the same site is just going away this can still happen for a moment.
- **What a page sends as its tab closes is in the network record on a busy computer too.** The last request reached the site, but on a loaded machine about half of them were missing from the record. The tab now waits as long as the browser needs at that moment, and at most a quarter of a second. In 95 closings on a busy computer one request was still missed.
- **A wait that its deadline cut short says so.** When the clock of the browser was a few milliseconds ahead, `wait` and `navigate` could answer `ok` at the very end of the time they were given, and a batch could still start a step.

The next eleven are by [@kadou111](https://github.com/kadou111), each with tests that fail on 0.40.2.

- **A reply that ends early is an error, not a result** ([#41](https://github.com/guangxiangdebizi/waymark-browser/pull/41)). When the connection broke off in the middle, an export of the Python client could be a part of the file and look complete, and the MCP bridge could end. Both now say `CONNECTION_LOST` and whether the command may have run. Nothing is sent twice.
- **Stopping a scheduled list is not a failure of the page it was at** ([#42](https://github.com/guangxiangdebizi/waymark-browser/pull/42)). The visit that was cut off counted as a timeout and moved the page back in the queue. Finished visits are kept, and the run says who stopped it.
- **Reading a whole page leaves nothing behind in the tab** ([#43](https://github.com/guangxiangdebizi/waymark-browser/pull/43)). Each whole read or extraction left four listeners on the page, and on a tab that stays open they added up.
- **A call that has given up no longer takes its turn** ([#44](https://github.com/guangxiangdebizi/waymark-browser/pull/44)). A task that waited for another one on the same form could get the turn after its call was over, and the next submission was refused with `CLAIMED_BY_OTHER_TASK` although nobody was submitting.
- **A new device takes no site data along on a newer Chromium** ([#51](https://github.com/guangxiangdebizi/waymark-browser/pull/51)). It keeps local and session storage in single files now, and changing the device of a profile left them there. A site could tie the new device to the old one.
- **Take over says so only when it happened** ([#48](https://github.com/guangxiangdebizi/waymark-browser/pull/48)). When the task had ended in between, the window still said that the AI was paused.
- **A Mac with an ordinary external monitor can use a chosen screen size** ([#52](https://github.com/guangxiangdebizi/waymark-browser/pull/52)). A scale of 1 was refused there. Three tests that took a Mac for another computer are corrected.
- **A conversation is read from its real beginning** ([#49](https://github.com/guangxiangdebizi/waymark-browser/pull/49)). A list that loads older messages only once scrolling has stopped was taken for complete too early.
- **The distance of a scroll is the one the page made** ([#50](https://github.com/guangxiangdebizi/waymark-browser/pull/50)). When the last turn of the wheel came late, half of it was reported.
- **A failed write of the visit record no longer keeps a site and a profile busy** ([#46](https://github.com/guangxiangdebizi/waymark-browser/pull/46)). They stayed so until Waymark was started again.
- **Two watched folders do not start each other's checks without end** ([#45](https://github.com/guangxiangdebizi/waymark-browser/pull/45)) while all places for modules are taken.

- The unit tests on macOS have a workflow of their own that runs once a week. A push no longer waits for a Mac to run tests that are known to fail there.

## v0.40.2 - Watch receipts, scrolling and large replies

Found while this version was made ready for the public:

- **An upgrade keeps your `config/local.json`.** `waymark setup` replaced the whole `config` folder, and with it the file the documentation tells you to put your own settings in. Tried by upgrading a real 0.10.0 installation from PyPI on Windows and on Linux.
- **The command line starts on Python 3.9 again.**
- **An ordinary Firefox is named as what it is.** A profile with `engine: "firefox"` waited three minutes for a browser that never answers. The Firefox that Playwright ships comes first now, and otherwise the answer says after 45 seconds which builds can be driven.
- The release workflow keeps Python packages and app files apart, and does not need npm.
- **One language at a time.** The ticket of `waymark demo` showed every label in Chinese and English side by side. It now follows `--lang` or the system language. An English page of the documentation is English only, the Chinese ones have files of their own, and a test keeps it that way.
- **`waymark demo` and the quickstarts name the buttons that are there.** They still described a Pause AI button in the side panel. In the tab of an agent it is **Take over**, and the refused write says `HUMAN_TAKEOVER`.

- **The last workspace survives a slow home page** (#397). Closing Waymark while a tab was still loading could replace the saved tab list with an empty one. Once shutdown starts, a late load can no longer rewrite the workspace or report a newly opened tab after the app has closed.

- **Find the result of a watch** (#407). The CLI shows the saved conditions, the notification destinations and whether notifications are enabled. A destination is not a delivery confirmation. You can look up the receipt with the schedule run ID or the recipe run ID.
- **A scroll stays in its target pane when the page paints late** (#404). Waymark waits for movement before placing the next wheel turn and checks the final position before reporting the distance.
- When a viewport contains no visible controls, the next page of a snapshot now reaches off-screen controls instead of repeating the same empty page (#400).
- **Less work for long replies and busy consoles** (#399, #400, #401, #403). Paging a large MCP reply no longer serializes the list for each row. Repeated snapshots skip redundant indexing. Background tasks omit updates when nobody is listening. Long ledger queries retain fewer event payloads, and the savings estimate is computed incrementally.
- The test for window handoff now checks each recipient independently of directory order (#402). The Linux benchmark samples only the target process family (#405). The representation benchmark adds a reproducible baseline for **0.40.1**, not a performance claim for this release (#406).
- Updated Electron to 45.8.2 and the MCP SDK to 1.32.3 (#408). Kept Playwright Core at 1.65.0: 1.66.1 changed the focus of background tabs in the unmodified browser control (#182).
  For an offline upgrade, prepare a clean directory from this release with `npm ci` and `node node_modules/electron/install.js`. Use that directory for `--deps` when staging. The 0.40.1 dependencies cannot be reused.

- **A Waymark that you close ends, whatever a page still waits for** (#396). A site asked for a passkey while the computer was locked: Windows shows nothing then and does not let the request be taken back, not even when the tab is closed, and the process waited for it for good. The next update found it still there, gave up, and left that Waymark closed. Now a process that has closed its data and does not end within 15 seconds is ended by a small helper, and says so in its log. The update does the same with older versions.
- **Closing goes through to its end** (#397). The desktop asked itself to quit a second time in the middle of closing, and that ended it there: what comes after the browser was left undone. The window goes at once, and `app.closed` in the activity log says that all was closed and how long it took.
- **A drop-down list nobody touched is not "unsaved input" any more** (#395). Every page with an ordinary list counted as half filled in: an update was refused, tidying left the tab open, and Waymark's own Insights page was one of them. When a page does hold something, `waymark stop` and the plan of an update name its address.

## v0.40.1 - What using 0.40.0 for real showed

- **An update renews the instructions of your AI now** (#383). The command line that an update installs came without them, so the copies stayed as they were and `waymark install-skills` ended with "The bundled skill is missing". The updaters are tried with an old copy from now on, and an archive without the instructions is not released.
- **`--out FILE.xlsx` works for `waymark recipes data` and `waymark recipes runs`** (#330). It was in the documentation, and the command line refused it. Every command that the documentation shows is given to the command line by a test now; it found one more, in the README of the package.
- **Each post about a hot topic has its own link** (#345) on the command line. The link of the topic stood there instead. Where a run found posts, the file that is named holds them too, and "time ran out on 0" is not said any more.
- **Several links in one line are all read** (#381). Two channels typed with a comma were taken for one, and the second was not even named as unread.
- **`waymark network rules test` without a file checks the rules in use** (#388). It ended in a traceback, and so did a policy file that is missing or no JSON.
- **A node link says all it needs, or you are told what is missing** (#391). A VLESS link with its own encryption, the padding of XHTTP, port hopping, a pinned certificate, ALPN: they were dropped without a word, "2 added" was the answer, and the nodes never connected. Now they reach the core, and what Waymark has no use for is named, in the console too.
  - A link that asks not to check the certificate of its server (`insecure=1`) is added only when you say so; it has to be a node you paste yourself. Subscriptions and public lists never get that, and their nodes say that they asked.
- An account of the pool that has no node at the moment is said to have none, not to use `REJECT`.

## v0.40.0 - Which way the traffic goes, and whose tab it is

- **Network rules: you decide which way your proxies leave the computer** (#388). A new page, **Accounts > Network rules**, says in one sentence whether your VPN carries the proxy pool and how much each way has carried today. Four ready answers, one press each: same as this computer, never use my VPN, save VPN traffic, through a proxy first.
  - **Rules of your own** are read from the top: for which traffic (an account, pages or script downloads, some sites, while a VPN is on), which way, which one if it fails, and how much a day at most. Every change can be taken back.
  - **Try an address** shows which rule it meets and where it leaves, without opening it; **Check every road** asks each way for an answer.
  - It is Waymark's own traffic only. No route, DNS or system proxy of the computer is changed, and no other app notices.
  - An account that wants no node can choose **Direct, by the network rules**, and so go around the VPN too.
  - If the counts cannot be saved the page says so; the limits go on by what is in memory.
  - The same for programs: `waymark network rules`, the `network` tool and the settings file. See [docs/network-rules.md](docs/network-rules.md).
- **The pool says when it goes over your VPN** (#387), and measures its nodes separately for each way. How the traffic is counted: at the door of the pool, so also short transfers, and it is kept for 30 days.
- **A test of many nodes shows how far it is** (#390), in the console and on the command line, and no longer runs into a time limit. How many nodes are asked at once follows how the line answers: a home router is not flooded, and dead nodes do not slow the test down.
- **A script can download through the exit of an account** (#389): `waymark network proxy --profile NAME` prints an address of this computer that works for an hour after its last use. No cookies are shared.
  - Everything of the pool now goes through a door of Waymark's own. It was tried with 600 tunnels at once, 200 MB both ways, half-closed connections, uploads that wait for a "continue", WebSockets, and rules that change while pages load: every byte arrived, none was sent twice, and no connection was left over.
- **An update no longer closes the pages of accounts behind a proxy** (#142). In server mode the new process takes the same local port again before it takes over the browser, so a half-written form stays on the page. If the port is taken, the rules changed or the node is gone, that browser restarts as before.
- **Accounts that keep no sign-ins can be made by name** (#378): `waymark profiles --create NAME --anonymous`, a tick in the console, and by itself when a new name is given a public node.
- **A phone account can be made in the console again.** Every one was refused: the console made an ordinary account first, and no account that is there may become a phone.
- **Every program has its own current tab** (#319, #374). Two programs of one agent no longer read each other's page; where nobody can tell which tab is meant, the answer asks. On Windows a terminal keeps its tabs from one command to the next, and tabs of a program that has ended can be closed by anybody.
- **What a tool does not know is said, with the right place for it** (#368). An argument with a wrong name was dropped without a word, and the call did something else. Now nothing is done and the answer names the argument that was meant. What a former version had, such as `mode` of `snapshot`, does not stop a program that was written for it: the call is made without, and the answer says so.
- **`read --grep-re PATTERN`** (#375) takes an expression that no shell changes; what Git Bash made a path of is put back, and "nothing found" says how it was looked for.
- **Reading gets the page that was meant** (#372, #379): a channel page whose link names the whole channel is not "another page", a sign-in that came instead is called one, the text of a frame nobody sees is never the page, and a page that has just opened gets a moment to show its text (`browser.firstTextMs`), also when only the name of the app stands there yet.
- **A browser that crashes does not take its tabs with it** (#307). They stay in the list with number, address and owner, and open again when somebody reads them. The answer to a form that was sent is not loaded a second time. A tab that rests is closed as it lies there; its browser was started for that.
- **Every time you see is by your clock** (#384). Settings > General has the time zone; the console, collected results, files, messages and new schedules use it. What an account shows to sites is not changed.
- Ready-made strategies:
  - **Prices**: tell me about any change, only when it gets cheaper, or only when it is back in stock, and below a price you name (#386).
  - **Accounts and posts** read a piece of music at Douyin: how often it was used and the works with it, page by page if you want more than the first (#376).
  - **Hot lists: "Posts about it"** looks up the topics that fit your words on Bilibili, YouTube, Reddit and Hacker News, and lists what people posted, with views and comments (#345).
  - **Three more lists** (#343): 36Kr popularity, the CLS wire and news of the market regulator SAMR. The last two are in order of time and say so.
  - **A price says when the product is in stock**, not only when it is not (#386).
  - **One file about everything that was collected** (#330): `waymark recipes data --out overview.xlsx` without a kind has a sheet that counts by strategy and site.
  - **Pages that take their time are waited for** (#377): the run looks at what is still on its way instead of counting seconds.
  - **A list may be typed as people type one** (#381): with commas or line by line, and a mistake is answered with an example.
- **Projects can have a Waymark of their own that updates with the others** (#385): `waymark start --port N --new`, `--adopt CONFIG` for one made by hand, `waymark forget --port N`. `waymark stop --port N` closes any Waymark of this computer, and says what is in progress there instead of cutting it off.
- **Installing over a running Waymark asks first** (#293): what would be interrupted is counted, and the browsers are handed over to the new version with their pages.
- **Graphics faults are written down** (#339). `waymark doctor` says when the graphics process has ended by itself more than once in a week, with the card and its driver.
- **Home is up to date while an agent works without a pause** (#382).
- **Home on a phone late at night**: the greeting of that hour is the longest and stood in two or three lines beside the search field. It has a line of its own now where the two do not fit, in every language.
- **The instructions for your AI** (#383) say that Waymark collects and watches, are renewed with every update, and are as long as you want: `waymark install-skills --words 800`, or a number in the console. What does not fit stands in a file beside them. Codex shows its model the names of skills and not what they are for, so it gets a second one whose name says it: `waymark-hot-lists-and-trending-topics`.
- **A second account on one exit is asked for on purpose** (#137), also when the pool chooses the node only later. An account that has its place keeps it when it changes its node.
- **Changed site packs reach whoever installed them**: three had changed without a new version number.
- **When another program answers on the port, the command line says so** instead of ending with a traceback.

## v0.39.1 - What the first evening with 0.39.0 showed

- **A captcha whose frame draws itself late is seen** (#364). Through a slow exit the box to tick appears seconds after its frame, and nobody looked again: Reddit's "Prove your humanity" counted as the page itself. A strategy goes on with other exits now, and names the captcha where none gets in.
- **Hot lists say which of your words they found** (#365), in a column of its own, and whether it stands only in the description. A title comes before a description. With the word "AI" 39 of 100 shares used to count as related, because their list says that its texts were written by AI; that sentence is cut off.
- **A price is that of the thing in your link** (#369). A link that names a colour or a size gets the price, the stock and the currency of that one; one that names none gets the lowest, shown as "from" where others cost more. It used to be the first in the shop's list.
- **More of what the strategies say is right** (#369). A price that moved less than the percentage you asked for is in the sentence, and only the message waits for the percentage. The gain per hour of a post goes by the time that has passed. A word you add does not hide what is new for the others, and "only this part" of a page is the part under the heading, not the line in the table of contents.
- **A YouTube channel is read whole** (#370): its Shorts and streams too, with the exact time of the newest fifteen things. Only the tab "Videos" was read, and nothing said so. Shorts are held against Shorts when it is said how far something is above the usual. A channel that YouTube leads on to another address is followed.
- **What came out lately comes first** (#373). At the first look for a word the last thirty days lead the list, and what has none of the words in title or description comes last and is counted. The table names the words that were found.
- **A date says no more than the site did** (#373). "3 years ago" had become a day of this month, without its year; now it is 2023.
- **Prices one can rely on** (#373). They stay in one currency: some shops show visitors from abroad their own money, and the table then followed the exchange rate. A price that a shop gives to search engines and does not show on its page is marked as one. Where only some sizes are left it says how many. And a price that falls a little at each look is told once all of it reaches the percentage you asked for; it never was.
- **What each account did last** (#373) stands in a table when none of them has anything new.
- **"Only this part" shows which part** (#373): the first look has the heading that was found and the text under it.
- **The command line and the table files say what they mean** (#371, #373). Each number has its name beside it; `waymark recipes show` is a few lines with an example instead of 80 KB; a schedule says when it runs next, by whose clock, and whether messages have somewhere to go. A CSV file has every row that was read, where it had the highlights, with times as people write them. New: `--out FILE`, and `waymark recipes data` with `--kind`, several `--text` and `--format`.
- **An update from a remote shell leaves no black window on the desktop** (#366). The script that starts Waymark had a console of its own, and it stood on the taskbar for as long as Waymark ran.
- **The list of Waymarks has no row for one that is gone** (#367). One that `waymark start` had run, and that ended in another way than by `waymark stop`, stayed in it as "not running", and nothing could start it.

## v0.39.0 - Collect without building anything

- **Five ready-made strategies on the Automations page** (#330): hot lists, accounts and posts, what is new about a word, prices, changes on pages. Paste a few links or words, say how often, and get one sentence with what is new, one short table, and the reason for whatever could not be read. No script, no sign-in, nothing to install. On the day of the release each was read through free nodes: the hot lists of 22 sites, accounts, posts, words and prices of 12, any site with an RSS feed, any shop that states its price for search engines, and any page. See [docs/strategies.md](docs/strategies.md).
  - **Your accounts take no part in it.** Pages are read by visitors of its own (`collect-1`, `collect-2` …), which keep no sign-ins and are another device behind every exit. What one exit is refused, others are asked for, up to eight. A captcha that a visitor met keeps no schedule of your accounts off the site, and strategies have places of their own, so they do not keep an account's schedules from their times.
  - **The first look only notes what is there.** From the second one on the news is what came since: a post that does far better than its account usually does, a topic that is new on a list, a price that moved, a sentence that was changed. A price in another currency is not compared, a number that is another one at each of four looks is a counter, and what was added to the list since is only noted.
  - **What was not read is said, page by page**: refused, gone, behind a sign-in, a wrong address. The text of a captcha or an error is never taken for the page, one bad line costs no other, and a button a shop puts before its products is gone through.
  - **"Tell me when there is something"** sends the finding to your chat, and nothing when there is none.
  - Everything that was read is kept, with the answers of the sites as they came: `data/collected/`, `waymark recipes data`, and for agents `schedules {"action": "collected"}`.
  - A site is data and no code: a new version of its site pack repairs it, and a pack of your own adds one.
- **One window for all Waymarks of a computer** (#338, Windows). On a computer with seven of them a restart had put seven windows on the desktop and seven icons on the taskbar. Now there is one of each.
  - The name beside the logo says which Waymark the window shows, with the number of things that wait for you in the others. Press it for the list: the one you choose comes to the same place, the one before goes on working out of sight, and one that is not running is started. The list in the console does the same while it is open in the window. With a single Waymark nothing of this is shown.
  - **A Waymark that starts by itself shows no window**: after sign-in, after an update, for a scheduled job. It comes when you ask for it: from the start menu, with `waymark start`, by pressing a notification, or by opening a tab from the console. Closing the window then puts it away and the work goes on; **Quit Waymark** in the window's menu ends it.
  - A Waymark you start yourself comes with the window and ends with it, as before. An update leaves the window as it was, also a minimised one.
  - The window opens where you last had it. An installed Waymark, and one whose window you pinned, keep their own taskbar icon.
  - **The start menu has one icon, and it leads somewhere.** It opens the Waymark you used last, or one that sent you a notification since. An icon whose Waymark is gone, with its release or its data, goes to the next one that starts. A test run that showed a notification used to take it; now it has one of its own.
  - **Pages do not notice.** They are drawn at the full rate, and a site reads the same size, focus, visibility and paint times. Hiding a window the usual way stops all of that: a page then has no first paint, animations run once a second, and a screenshot of a page at rest never comes.
  - `WAYMARK_START_WINDOW` sets it for one start: `front`, `behind` or `none`.
- **`waymark start --port N` starts the instance of that port** (#360). When it was not running, an empty Waymark without any account came up in its place, and the right one could not start beside it. The start script of an instance no longer takes over a proxy from the shell of whoever runs it.
- **Free nodes, kept apart from your accounts** (#321, #322). Add the address of a list that anybody can read, or of the page or feed that posts a new list every day, as a **public list** (Proxies → Add). Its nodes serve only accounts without sign-ins; an account that signs in never gets one, by no choice and no failover, and leaves one at once when you switch its sign-ins on. A node of such a list that leads into your own network is left out, a list the proxy core cannot live with is set aside and your own nodes go on, and while no account needs the pool it reads no list and asks no node.
- **Where a node really leaves is measured** (#323), for all nodes, once a day. Of 116 nodes on one such list 48 named another country than the one they left from. The Proxies page says how many addresses the working nodes have, because sites count visitors by address.
- **A subscription with a node the core does not take works with the others** (#320). One bad node used to stop the pool. Share links of `tuic`, `anytls` and `wireguard` are read too, and `vless` and `hysteria2` ones with more of their settings (#324).
- **What a subscription says is no longer trusted** (#355): a link to a channel is not taken for a proxy, no list writes its own words into the head of a request, and a file made of empty lines does not stop Waymark for half a minute. Each source has its own turn (#357): one that fails is asked again soon and then less and less often, and the others keep their time. Where only some lists of a page come, yesterday's nodes stay beside the new ones, and the others are asked for again soon (#359).
- **The first page through a node that was just chosen waits for it** (#325), an anonymous account comes off an exit that is gone (#326), and an account keeps its node when the list is read again and names it otherwise (#331). A page that is opened while a browser ends for its new exit waits for the new one, and is no longer refused (#358). A proxy core that was ended by force leaves no folder behind (#335).
- **`read {"format": "markdown"}` gives Markdown** (#340): headings, lists, tables and code of what a page shows. It used to give plain text and say so.
- **Schedules of a recipe show what it found**, on their card and as a table file (#328).
  - One that only reads goes on with a new version of its recipe, unless its first number changed; one that publishes or changes something waits for you, as before (#329).
  - One that only reads begins anew at each time of its schedule. A list that takes longer than a run has is read in turns: what no run has read comes first, then what was read longest ago, and a run that ends early hands over what it has (#333).
  - Where a site asks for a person, a run that you started leaves its page open, and "Handle it" leads you there. It used to close the tab with the captcha in it (#332).
  - Two that run at the same time in one account have a tab each. They shared one, and each read what the other had opened (#332).
  - A check that cleared by itself, or a captcha that was solved, no longer counts as a refusal and rests the site for hours (#327).
- **The place of an exit is asked for once a week and not at every start** (#334), and it is kept for the network of an address, as exits of a pool change theirs. The services that name a time zone refuse an address that asks too often, and then nobody named one until the next day; a third one, GeoJS, is asked where the first refuses. `network.placeDays` sets another time.
- **An account keeps its time zone and languages while the services disagree about its exit** (#356). Two of them name different cities for many addresses, and an account moved from one to the other with whoever answered that day. It goes along when the exit really is in another country. And a service that knows only the country of an address, as of many data centres, no longer puts the account into Chicago, on a lake in Kansas (#361).
- **No address of an exit is written down any more** (#342). An account whose device changes with its exit had it in `persona.json` and in the ledger; there is a salted hash now.
- **A captcha that waits for a person no longer fills the ledger** (#346). The moving pointer asked every other second whether it may move, and each no was recorded as an act that was refused: 66,406 entries on one computer, under an agent called "Unknown". Ledgers from before are counted without them.
- **A workflow stops over a captcha of its own, not over one in another tab** (#352), and a refusal that a visitor without sign-ins met no longer rests the site for your accounts (#348). A site that turned a scheduled recipe away is named as the reason, and the schedule keeps its times (#351).
- **Automations and Schedules open at once** (#350): 7 to 11 ms where it took half a second and more with a dozen schedules, and nothing else waits meanwhile. The form of a schedule keeps what you typed (#349), and an installed automation stays in sight when its folder is gone (#353).
- **On a phone a long result opens at its beginning** (#354), and no longer at the last row.
- **The button that closes tabs says so in every language** (#341). In seven it said "Disabled".
- Where Windows cannot keep keys, adding a subscription says why and what helps, and no longer quotes PowerShell (#337).
- **Closed the moment it is ready, Waymark ends in good order** (#363). It used to be cut off there, and the next start said that it had ended unexpectedly. And the strip of tabs takes a change of the window's size before its first tabs are there (#362).
- **On Linux a call hears at once that its browser was killed** (#336). A wait could go on to the end of its time and then say that the tab was closed, and a navigation was called failed: 18 of 48 runs on a server, none on Windows. The kernel's own mark for a process that ends is read now.

### Read before upgrading

- On a Windows computer with several Waymarks one window is left after the upgrade (#338): that of the last one upgraded. The name at the top left leads to all others. From the next sign-in on there is none until you open it from the start menu ("Waymark Browser") or with `waymark start`. Work goes on without it.
- A subscription you added for free nodes counts as your own, and accounts may use its nodes. Remove it and add the address again as a public list.
- `status` of `network` names the regions as measured. `region:` may choose other nodes than before.
- A list of a scheduled recipe that is longer than one run can read is no longer a failed run. It says how much is left and goes on there the next time.

## v0.38.0 - Sign-ins that stay

What came out of putting 0.37.0 on every computer, and two decisions about accounts.

- **Sign-ins that a site keeps only for the session are there after a restart in every browser** (#304): Chrome, Edge, Chromium and Firefox now, as the window has done for its own tabs. The copy is sealed, goes when you sign out, and never exists for an anonymous account; an account that uses two browsers has one for each. Settings → Saved sign-ins has a switch; turning it off deletes what was kept at once.
- **An AI that closes several tabs at once signs nobody out.** A sign-in for the session ends with the last tab of Chrome and Edge, so Waymark reads it first and gives it back. When all tabs went at the same moment, as at the end of a task, each took another for the last one and nobody read it (#304).
- **Where Windows cannot encrypt cookies, a start on a busy computer costs no sign-in** (#143). Waymark keeps them itself there. When Windows had not answered within 10 seconds, that start kept nothing; now what Windows said before holds, and a late answer still counts.
- **An upgrade in place takes along what starts a Waymark that is not running** (#314): the command line and the release that `waymark start` and `waymark run` start. Both had stayed at the release of the first installation, on two computers at 0.30.0 while every instance ran 0.36.0. `waymark doctor` names one that is behind and the command that brings it along, where it used to advise restarting the newer instance.
- **A new account shows this computer's own graphics card** (#213). Until now each got another card of the same generation. Chrome has no control for that name, so a script answered for it in every page, and a site that checks its functions could tell: on our test range 6 of 6 visits, against none of an ordinary Chrome. Screen, cores, time zone and languages differ between accounts as before, and no two accounts get the same device while another is free.
  - **Accounts you have keep the card their sites know**, also over a start in which the computer's graphics driver was missing. Accounts > an account now says which card that is.
  - Another card stays a choice, when you make an account or with `device.gpu: "random"` (or a card by name), and says what it costs where you make it.
  - `device.change` never draws a device that looks like the last one. The card stays; add `gpu` to change it too. An experiment with a `seed` gets other devices than in 0.37 unless it sets `gpu: "random"`.
  - In the [network record](docs/network-record.md) a site that sends the name of the card is now noticed with Intel, AMD and Apple cards as well.
- **The first box of a page is answered and recorded like any other** (#315). In the first moments after a start the window did not know the browser behind it yet: a `confirm()` in the page opened by the first call was closed without the setting being asked, and the record said "closed" with nobody named.
- **An account keeps its time zone when only its country can be measured** (#318). The two services that name a time zone refuse an address that asks too often; the third one knows the country only. An account in New York then became one in Los Angeles, and came back at the next start that was answered. Now what was measured before stays, and a new account on this computer's own line takes this computer's zone where that lies in the country.
- **`waymark run` no longer calls work that was done a failure** when the browser had to be ended by force (#317). The receipt said "not closed", the exit code was 1, and the next step of a chain did not run.

### Read before upgrading

- The upgrade itself restarts the browsers once more; sign-ins for the session only are kept from the next restart on.
- An anonymous account with `device.change` keeps this computer's card when it changes its device; set `gpu` as well to change it.
- The factor `persona.webgl` of `waymark experiment` is `off` by itself now; `on` asks for another card.

## v0.37.0 - Every job to its end

What was wrong on real work was collected from this repository, from a machine that runs jobs day and night, and from a range of test sites with a judge for each job, and put right.

What changes for you:

- **Several agents scroll and load at the same time.** In Chrome and Edge only the tab in front was drawn at full speed; lists that load on scrolling stood still in all others (1 picture a second, now 60) (#248).
- **A page that does not answer holds up nothing.** An action that leads to one comes back within seconds, says that it was sent and that the next page has not come (`outcome: "unknown"`, `waitingFor`). It used to hang for two minutes and look like a failure (#284).
- **A browser that crashes or hangs comes back in one try and signs nobody out** (#283, #300).
- **Long pages are read to their end.** `read {whole: true}` goes through lists, documents, grids and feeds that hold only what is in view, and puts the page back. A list of 5,000 rows comes back line by line; before, 18 of them did (#269). What an agent has worked out to read from a site can be kept by name (`read {fields, as: "name"}`) and used again by it, by a workflow or by another agent (#186).
- **Phones behave like phones.** The keyboard takes its room from the page, so comment boxes and send buttons that wait for it work (#249). A code in six boxes goes in with one call and appears in no reply and no record (#250).
- **Exact text finds its element**, whatever the tag, in frames and shadow roots, and by every name a snapshot shows (#251).
- **A click tells everything it set off**: a tab that opens, a file the page saves by itself, a file window that comes late. Files a page saves end in Waymark's list of downloads, with a name to fetch them by (#264, #265, #267, #287).
- **A script is made of your own work.** With several agents at one Waymark, `scripts synthesize` took the last work of anybody, another account's included. It starts from the caller's own session now, and says so when there is none (#290).
- **Schedules say what went wrong**: the site answered 502, the address does not exist, this computer had no line; and which times were missed while Waymark was off (#275, #276).
- **Every field is filled by its kind**, however it was named: dates, times, months, colours, sliders, choices and switches, by reference, selector or name, with mouse and finger (#270).
- **You see the files that came**: a list of downloads under Tasks, on a phone too, and a note in the window ("report.xlsx saved") with the folder one press away (#292).
- **Do something with several at once**: choose tasks, tabs, schedules, accounts or sign-ins, act on all of them, see which were refused and why, and try those again (#238). Deleted schedules go to a trash first.
- **All your Waymarks on one page**: which run, what each is called, and how much waits for you there (#242).
- **Settings you can find**: seven groups, a search, a mark at what differs from the default and a way back to it; Ctrl+K searches everything (#239, #240, #241).
- **A Windows installer** can be made from a release with one command (`npm run installer`), and a desktop start that fails says why (#245, #246, #247).

### Read before upgrading

- An instance with a paused schedule could not be upgraded in place (`KeyError: nextAt`); it stayed on its old release and went on working. The upgrade script of this release does it (#281).
- `stage` and `upgrade_windows.py` want the published sums of a release: the folder `release_archive.py --release` makes, `--published DIR`, or `--allow-unverified` (#49).
- `schedules remove` moves a schedule to the trash. `restore` brings it back, `purge` deletes it for good (#238).
- Another agent's tab can no longer be closed or taken over while its owner can come back; the answer is `TAB_OWNED_BY_OTHER_TASK`. A person closes everything, as before (#280).
- Exact text that stands in a plain `span` and in a plain `p` is now ambiguous. The `span` used to be taken without a word (#251).
- A recipe that posts text and wants it judged says `"content": true` on that step. Every other field is typed as given and shown to no check (#278). A workflow step that fills a form says `"content": false` (#294).
- A scheduled page that answers with a status of 500 or more is a failed run now (#276).
- On a phone profile, sliders and pictures to be clicked in order are no longer tried with a mouse; they go to the agent (#202).
- Node.js has to be 22.13 or newer, as schedules, access tokens and accounts have needed for some time; `waymark doctor` and the start say so now. Older 22 versions passed for good and lacked the database.

### Pages and input

- Input that can open a file picker waits until the page hands pickers over: one Enter in twenty lost its picker (#282).
- A word with a character outside ASCII (Chinese, é, an emoji) is entered once where the page writes its field anew on every input, draws its editor anew or leads on to the next field. It was in there twice (#309).
- Text that no key wrote (Chinese, everything on a phone, text entered at once) comes with the key event of an input method, which many pages wait for. Shortcuts are those of the system the page sees (#207).
- A choice inside its label is no longer called by all its options, so scripts keep finding it after a new look (#279). `@value` of a radio button or a box gives its value; `@checked` tells the state (#272).
- `read` with fields on a page that is gone or asks for a sign-in says so first, with status and address (#271).
- The network record reads what a page sends as base64 also when it ends with `=`, and masks a known secret in it. Such a body was taken for an empty form field: the site report left it out, and a password or token wrapped like that as a whole body stood in the record (#313).
- The network record has every request, also when the page does not read the answer, and the requests of an action are found by its id over MCP too (#285).
- The first picture of a phone tab no longer shows the page as tiles (#273). `pdf` prints a tab of Chrome or Edge in the desktop app as well (#301).
- What a click sets off in the page has happened before the next input of the same action. Text pasted right after a click could go into the field before (#244).
- Scrolling a target to its end no longer goes on into the list inside it on a slow computer (#312).
- A field named by selector is worked on in its own document, frames included, and `press` with a target sends the key there, not to whatever has the focus (#266, #268).
- A menu or a sheet the agent opened stays open while it thinks. The idle movement of the pointer closed it (#286).
- Hidden captcha markup, badges, charts and links to a help page no longer count as a check, so an action does not wait 30 seconds for one that is not there (#289).
- One place delivers mouse, keys and touch, and a check refuses any other (#202). `discover {"query": "channels"}` lists ways to work beside tabs; a module can bring one (#201, [channels](docs/channels.md)).
- An engine shard gets as long as a call asks for, not 45 seconds (#288).

### Schedules, recipes and accounts

- A sign-in check (`auth_status`) of an account with a proxy goes through that proxy. In Chrome and Edge it was sent from this computer's own address, with the account's cookies, in every release since 18 December 2026 up to 0.36.0 (#305).
- A profile that shows another system (`personaOs`) keeps it over a changed device and a new identity; it fell back to the system of the computer (#310).
- A phone profile keeps its Wi-Fi over a reload; on a computer with a cable it said `ethernet`. In Chrome before 159, frames of other sites see the phone's screen as well (#311).
- One's own recipes, scripts and schedules have no ceilings any more, only defaults that can be raised. Packages of others keep 14 rules, each with its reason in the refusal. `schedules.pagesAtOnce` sets how many pages are read side by side (#220).
- `schedules.resultRetentionDays` lets go of the files of old runs, never the newest of a schedule; the default keeps all (#220).
- A run says who started it and who stopped it (#259). `ecosystem.trustedModules` holds without a restart (#253).
- The ledger keeps every way an action named its target, so a script made of actions by role and name has targets, too (#277). Recipes type amounts, dates and short names (#278).
- One saved script that is no valid package hides no other (#257).
- A Chrome, Edge or Chromium that crashes or hangs signs nobody out. Sign-ins that a site keeps only for the session were gone with it, and where Windows cannot encrypt cookies, all of them. Waymark gives the next browser of the profile what the last one held.
- `cookies import` with `fromBrowser` and `parts` takes the storage of sites, bookmarks and history from an installed browser, and the newest cookies that were not yet in its main file (#87, #274).

### Network

- A page of the own network that fails behind a proxy says that the proxy is the reason, and which call helps. `directHosts`, for all or for one account, names hosts that go around it (#255). A rule for `*.example.com` holds for `example.com` as well (#254).
- The reason why an address failed is no longer lost for a tab that the call opened (#256).

### Running it

- `waymark clients repair` moves AI tools that are registered at a port where no Waymark answers; `waymark doctor` names them (#252).
- After one slow answer of the browser, new tabs are refused for half a minute at most, not for two (#308).
- The window opens its start page also when agents had tabs open before a restart (#306). A tab a person has gone to stays when its task is stopped, also in Chrome or Edge, and going there no longer leaves a refused request of "Unknown" in the history (#299). A quiet agent hears that its tab was closed meanwhile (#302).
- One Waymark runs per data folder; a second start brings the window of the first forward (#246).
- An installed copy says why it does not start, and Windows shows one Waymark icon instead of an "Electron" that opens an empty window (#245, #291).
- A data folder below a user name that is not in ASCII no longer ends the first start of a new release (#258).
- Counting what is on the disk holds up no other request; Settings show the last count and from when it is (#262).

## v0.36.0 - A console that stays calm

A console that stays calm when there is a lot in it (#227). It is now looked at with the largest numbers seen on a real instance and with four times those, on a phone and on a desktop, before a change goes in (#231).

What changes for you:

- **Home answers three questions**: what waits for you, what runs, what comes next. It fits the window, however much is going on. Failed schedules you have not looked at yet have one line that always has a place, and looking at them on one device is enough (#234).
- **Four places for every day**: Home, Tasks, Schedules, Accounts. The rest is below a line, on a phone behind **More**, and the phone has a bar with words at the bottom. Every `#/...` address of before still works (#237).
- **One line for a thing**, with search, filters, sorting and groups above and everything about one of them in a pane beside the list: tasks, tabs, schedules, accounts, proxy nodes and saved sign-ins (#232, #233, #235, #236).
- **Accounts, Proxies and Sign-ins are three views** and no longer one page of 3,700 px. A state says only what Waymark knows. Before an account goes to the bin, the schedules that use it are named (#235).
- **Go to a tab, suspend it, close it.** What would be lost or is needed now stays and is named, and is closed when you say so again. Closed tabs can be opened again for ten minutes (#236).

Fixed:

- Pictures of tasks were missing on instances whose data folder is below a folder that starts with a dot (#228).
- Another exit, or another setting that closes a profile's tabs, no longer ends the work of an agent without asking. The answer is `reason: "profile-working"` with the tabs and tasks it would cost; the console asks first, and `?force=1` goes ahead (#229).
- "Watch" on a phone opened a window on the computer at home. It is the live view now, which leads back to where you were (#230).
- The excerpt on a schedule leaves out the menus and links of a page (#233).

API: `POST /api/tabs/close`, `/suspend`, `/activate` and `/reopen` with the rights of `/tidy`; `POST /api/schedules/:id/seen`; `GET /api/tasks?profile=`; `POST /api/tasks/:id/watch` says in `window` whether a window came to the front.

## v0.35.1 - A browser that hangs is started again

- **A browser that hangs no longer takes its profile with it** (#224). An external Chrome or Edge that stopped answering kept its connection, its slot and its folder, so every call ran into the 120 second deadline until Waymark was restarted. It is now asked every 10 seconds, ended after 20 seconds of silence (`browser.hygiene.browserSilentMs`, 0 never) and started again by the next tab. The ledger has `browser.unresponsive`, and `/api/health` lists who owes an answer.
- `evaluate` keeps to its `timeoutMs` on a page that hangs. It waited without limit before the script began; now it says that the script was not started.
- Closing a tab or a profile, `/api/health` and tidying no longer wait for a browser that does not answer.
- The local proxy bridge has room for 512 connections per profile, more than a browser opens, and no longer 256 for all of them together. One busy browser could use those up, and pages then failed with `503`. `network.maxBridgeConnections` sets another number, `0` is none (#220).

## v0.35.0 - Upgrades that lose nothing, and schedules that run side by side

What changes for you:

- **An upgrade changes the release and nothing else.** Settings that an instance had only as environment variables, its exit and its key store stay as they were, and are compared before the old release is let go (#208). Upgrades from 0.30, 0.32, 0.33 and 0.34 are now run for real before a release.
- **It comes back after a restart.** `waymark service install` starts your instances when you sign in, and you hear how long they were gone and which schedules missed their time (#221).
- **Schedules run beside each other**, three workflow modules at once unless you set another number (#218), **and their cards say what came out**: a conclusion, the first rows, files (#211).
- **Ask for as much as you need.** Quantities have good defaults and no fixed maximum, and what is too large for a reply goes to a file (#220).
- **Every look at a page notices a verification**, so the local reader starts for clients that only use `evaluate` as well (#222).
- **Many accounts take turns** at the browsers a computer can hold, instead of an error for whoever comes too early (#223).
- **See what your tabs cost and tidy up**: a page in the console says which are loaded, whose they are and why they stay (#209).

### Read before upgrading

- At `maxConcurrentExternalBrowsers` a call now waits up to 45 seconds for a free browser before it fails with `ENGINE_BUSY`. A client that counts on failing at once sets `browser.hygiene.externalBrowserWaitMs: 0` (#223).
- Workflow modules of schedules now run beside each other, up to three at once; until 0.34 there was only ever one. Two modules that write the same file need times apart, or `ecosystem.modulesAtOnce: 1`, which gives the old behaviour (#218).
- Two modules that visit the same sites in a different order can now meet. The one that would close the circle gets an error with `code: "SITE_DEADLOCK"`; a module may catch it and go on elsewhere (#218).
- A `batch` stops at a `wait` that ends on a new verification. A `wait` takes as long as it says; it was cut to 30 seconds. `RESULT_TOO_LARGE` no longer has `maxAllowed` (#220, #222).
- The record of a page plan now keeps the title of the page and about 280 characters of its text, for the card. A module that already returned a text called `summary` now has it as the message of its run, in place of "N rows" (#211).

### Upgrades and restarts

- `scripts/upgrade_windows.py` reads the environment of the running process, whichever release it is, and writes what belongs to the instance (`WAYMARK_KEY_BACKEND`, `WAYMARK_PYTHON`, `WAYMARK_ACCESS_MODE`, ...) to its `config.json` under `environment`. It holds however the instance is started; a variable that is set wins. The proxy an instance was started with stays its exit, and the variables of the shell that runs the upgrade no longer reach it. Anything that did not arrive takes the upgrade back (#208).
- `rollout_windows.py` finds the command line where Python imports it from: a user folder, a virtual environment or for all users. `stage` and `start` need none (#210).
- `waymark service install|status|start|remove`: one entry in Task Scheduler, launchd or systemd. An instance that was started three times within an hour is left down, and `waymark doctor` says so. New notification `interrupted`, on by default, and `instance.resumed` in the ledger ([docs/service.md](docs/service.md)) (#221).
- The ledger names the exit of a browser that was started afresh, as it did for one taken over.

### Schedules

- `ecosystem.modulesAtOnce`, in Settings → When AI is working and in the settings file: any whole number from 1, in force without a restart. A due module that waits says why on its card: its own module is running, all places are taken, a site is in use, or memory is short (#218).
- A workflow module may return `summary` and `blocks` (table, markdown, metrics, link, image, file) and write files into `ctx.folder`. The card of a schedule shows the conclusion, the first rows and the files, and the last success while it runs again or after a failure. On a phone each row is a card (#211).
- Runs that wait for one site get it in the order they came. Two recipes, or a recipe and a module, could wait for each other's site until their time was over, and stopping a recipe that waited did nothing until the site was free (#218).
- A workflow module that returned more than 256 KB failed after its work was done. The whole result is now kept in a file beside the run and read by exports; the record has its beginning. An export of many runs was empty when the newest run alone was larger than 48 MB (#220).
- `limitMinutes` and `waymark run --until` have no upper limit (#220).
- What `evaluate`, `wait`, `screenshot`, `pdf`, `diff` and `grep` say about a verification now rests the site when a module asks, and `extract` from an address waits for its turn (#222).

### Agents

- `evaluate`, `wait`, `screenshot` and `pdf` notice a verification drawn after the page settled, start the local attempt and return `challenge`, as `read` and `snapshot` did. A script that fails on such a page has it in its error (#222).
- `evaluate`, `wait`, `batch`, saved scripts, extraction, uploads, `grep`, `history`, `audit` and all time arguments keep their defaults and have no fixed maximum. The command line and both SDKs wait as long as the call asks. `waymark wait --ms 20000` returned after 10 seconds (#220).
- `evaluate` and `read` take `save: true` (`waymark eval --out FILE`, `waymark read --out FILE`). A result that needs more than half of the free memory goes to a file by itself (#220).
- A subscription keeps all its proxy nodes; it was cut at 512 without a word (#220).

### Browsers and tabs

- At `maxConcurrentExternalBrowsers`, a call waits in line for the next free browser, first come first served. A browser without tabs gives up its grace period when somebody waits. `ENGINE_BUSY` comes at the end of the wait and names who has the browsers, since when, and `retryAfterMs`. A caller that left no longer cancels the start of a browser others wait for, and one that once failed to close no longer keeps its slot until a restart (#223).
- Console page "Tabs", also from the desktop window's list of all tabs: how many are loaded, suspended and not loaded since a restart, whose task each is, how long it has been idle and why it stays. What finished tasks left can be tidied up from a list you see first; pages you used or took over, unsent input and anything uncertain stay. `GET /api/tabs`, `POST /api/tabs/tidy`. A task that opens many tabs is told how to go on in one it has (#209).
- Setting "Suspend idle background tabs" (`browser.hygiene.idleAgentTabTtlMs`), off by default. Idle suspension and the tab limit no longer take a page with unsent input, an open file picker or a pending confirmation; a page a person took over stays theirs when the task ends; suspending the last tab keeps session sign-ins (#209).
- A browser is known by its version from the moment it is ready. On a busy computer the version could stay unknown: the persona then named another Chrome than the one that ran, and an update restarted a browser that had not changed (#142).
- How a browser ended is read once it has really ended. Sync took a normal close for a crash now and then, a browser that crashed after an update counted as closed normally, and one could start in a folder that the one before still held. A closing browser gets 10 seconds instead of 3 (#214).
- `HOST_STARVED` no longer counts as a failure of a schedule (#223). The desktop window opens Capabilities and Automations in the console (#209).

## v0.34.0 - Sign in once, and requests that look like Chrome's own

What changes for you:

- **Sign in once.** What you type on a website's own sign-in page is kept, encrypted, once it has worked, and an AI signs in again with it when a task needs it (#59). No extra window, nothing to press. **Settings → Saved sign-ins** lists, pauses and deletes them, and **Ask me first** lets you approve every use.
- **Requests of a persona look like Chrome's own again.** Chrome was started with the persona's languages and told them a second time over DevTools; that moved `Accept-Language` in every request to a place where no Chrome sends it, which a site sees without any script. It is no longer told twice.
- **A profile on Chromium** no longer runs the experiments of its test configuration, such as telling a site one language only, which no Chrome of that version does. Chrome and Edge never had them.

### Read before upgrading

- Saving and using sign-ins is on, and no use is asked about. For the old way, choose **Ask me first** or run `waymark passwords --approval ask` before agents work.
- **More → Passwords and sign-in settings** and its separate window are gone. Accounts saved there are taken over at the first start. Earlier releases cannot read the new file: keep the backup of the upgrade if you may go back.
- A page in which a saved sign-in was typed refuses an agent's scripts until it is reloaded.

### Saved sign-ins (#59)

- They now work on forms that run on scripts, forms in two steps, addresses with a query, behind a proxy, in Chrome, Edge, Chromium and Electron, and on a server without a window. Before, only a classic form of the desktop app without a query qualified. Waymark types into the page's own fields and the page sends its own form; the separate request of its own is gone.
- An agent clicks the button that the snapshot marks `[saved sign-in: click to sign in]`; `signIn.outcome` says `signed_in`, `needs_code`, `refused` or `unknown`. One attempt, no other account in its place, and a refused one rests until a person signs in with it or resumes it.
- Not kept: wrong passwords, sign-ups, new-password forms, one-time codes, anonymous profiles. A changed password replaces the old one once it has worked.
- Accounts and passwords stay out of snapshots, replies, errors and the ledger, also when the page shows or returns the password. `signin.use` in the ledger names the profile, the site, the masked account and the outcome.
- `waymark passwords --approval auto|ask`, `--list` and `--remove ID`; `/api/sign-ins` for the console. Agents may not change any of it.

## v0.33.0 - Automations, one account on two computers, and updates that leave your browser open

What changes for you:

- **Automations.** Pick one in the console, fill in a form, run it or give it a time. It stops at the draft unless you allow more, and goes on where it was cut off (#94, #139).
- **The same account on two computers.** Turn on **Keep in sync** once; sign-ins, site data and settings follow you, encrypted before they leave (#123).
- **An update no longer closes your browser windows.** Pages, half-typed text and sign-ins in memory stay (#142).
- **Results come to you.** Export to Excel, and a message to Feishu, DingTalk, WeCom, Slack or Discord when a job is done or needs you (#121, #111).
- **Accounts are easy to look after.** Copy, group, export, back up, trash and restore; each may have extensions and notes (#114, #116, #120, #110).
- **Each profile is one person on one device.** Its own way of typing and pointing, and a whole Android phone if you choose one (#180, #181, #144).
- **Agents need fewer and shorter calls**, and two of them no longer overwrite each other (#101, #105, #185, #187).
- **You stay in charge.** What began before you paused or took over does not go on afterwards, and `review-writes` asks before anything is sent, paid or deleted (#175).

### Read before upgrading

- A schedule reads one page at a time in each profile, also when the pages are on different sites. Two schedules that ran side by side in one profile now take turns; give them a profile each to keep both going.
- `browser.cadence.pagesPerHourBudget` (default 120) now limits what a site gets through one exit from schedules and agents together. If you set it lower than what your schedules ask of a site, they wait or are skipped as `SITE_PACED`.
- A profile is no longer given a proxy or pool node that another profile has, unless `network.maxProfilesPerExit` allows it. Profiles that share an exit now keep doing so.
- A workflow module that goes to a site at rest gets the code `SITE_PACED` where it got `SITE_COOLDOWN`, with `retryAfterMs` beside `until`.

### Automations and schedules

- Recipes (#94): a plaza automation can now be a recipe, with typed inputs (text, file, choice, number, yes/no, bounded lists), named phases with their own time budget, `upload`, `waitUntil`, `if`, bounded `repeat` and `forEach`, read-back checks and the highest effect it has (`read < draft < publish < delete < pay`). A run holds its profile, so idle reclaim no longer closes its browser between phases; it writes a checkpoint after each phase and the intent before each irreversible phase, so running the same work again continues it and never uploads or publishes twice; it stops before a phase that needs a grant, so by default it ends at the draft; and a field that differs on the page stops it before publishing, naming the field, what was expected, what is there, with a screenshot. Navigation outside the recipe's sites stops the run. See [docs/recipes.md](docs/recipes.md).
- `waymark recipes list|show|install|run|schedule|runs|resume|stop|ungrant|save-script` and `/api/recipes`. Agents find and run recipes with the existing `plugins` and `schedules` tools (`schedules run` with `plan.recipe` runs one once); no tool or schema was added. A person grants an effect above draft for one run or one schedule; agents never can. A schedule that publishes, deletes or pays needs that grant to be on, shows it, and loses it with one click; a missed run of such a schedule is never made up for. Each run has a receipt with phases, checks, values, screenshots and rows. A saved script can be saved as a recipe.
- Console → Automations (#94): browse recipes by site and effect, see their permissions and phases before installing, fill in a form drawn from their inputs, run now or on a schedule, follow the phase of a running one and stop it, allow publishing at the gate, continue a stopped run, read each run's receipt, and update with a diff or roll back. In all eight languages, on a phone and a desktop.
- A built-in recipe speaks the language of your console, and a list in its form takes rows pasted from a spreadsheet (#94, #139).
- Creator works tracker (#139), a built-in read recipe: give it a list of creators on Bilibili and Douyin and it reads each one's newest public works and counters through the site packs, one row per work and visit. A refused route gives way to the next, a captcha rests the site in the schedules' pacer while the other site goes on, a renamed creator is reported by name, missing counters stay empty instead of 0, and a stopped run reads no creator twice when started again. A site change is repaired by updating its pack.
- A recipe's acts pass the guardrails of the one automation runner: the profile's breaker and hourly write cap and the content gate before each act, the risk check after it.
- Site packs can say how a refusal looks (`refusals[].match`: a selector, words in the title, the code of the answer, the HTTP status), so a recipe can tell a refused route from an empty one.
- Pacing keeps one record of visits for each site, exit and type of page (#135). It is stored with the schedules, so limits hold for all profiles behind an exit together and survive a restart; before, each profile had a full budget of its own and forgot it when Waymark closed. While one site rests, due schedules of other sites go on. Three limits apply: one page at a time in a profile, a gap, sessions with breaks, and hourly and daily visits for a site through one exit, and a total for the exit. Paths whose measured address is the same (two local proxy ports, for example) count as one exit; only a salted hash of the address is stored.
- A refusal pauses 3 hours, twice as long each time it follows a pause, up to 48, and at least what `Retry-After` asks for. A 403 or a sign-in page pauses that type of page; a captcha, a 429, or a second type within an hour pauses the site. It was one hour for the whole origin. A page that works again for the same profile ends the pause. Pauses from before the upgrade are kept.
- `read` tells an agent whose site is at rest when to come back and which of its other sites are free (`cadence.resting`, `cadence.otherSites`). `waymark schedules pace`, `GET /api/pacing` and the `schedules` tool's `pace` answer the same for sites you name. With `browser.cadence.enforce: "refuse"` such a page is not opened and the call fails with `SITE_PACED` and `retryAfterMs`.
- `waymark run <schedule|workflow|job.json> --until 50m` runs one job from start to end (#141): it checks, starts a Waymark on a free port or uses the open one, runs, closes what it opened, looks for processes left over and ends only those, and writes a receipt. The exit code says done (0), more to do (8) or failed (1). The receipt is written when the run starts and finished even if closing fails; a run that vanished is marked `died` by the next start. Two starts at once give one run. `--then` starts the next command once everything is closed.
- `waymark schedules install` lets Windows Task Scheduler, launchd or a systemd user timer start a schedule, so that Waymark need not stay open for it. The entry asks every hour whether the schedule is due, which takes about 0.2 seconds and starts no browser. `installed` lists these entries and `uninstall` removes them.
- A run waits for the memory it needs before it starts a browser, and says `HOST_STARVED` when this computer was the reason that nothing was read.
- A schedule that fails three times in a row is tried less often, up to a week apart, and the console says so. It returns to its times after a success or an edit. Failures of an overloaded computer do not count.
- A workflow module can say what comes after its run: `next`, `done` and `more` beside its rows. `ctx.deadline` tells it how long it has, and a schedule with `watch` is left out while the file or folder it names has not changed.
- A running schedule can be stopped from the console, with `waymark schedules stop` and `POST /api/schedules/:id/stop`. Runs that a crash cut off are closed when Waymark starts, so the next one no longer waits for their time to pass.
- A schedule can go back to a list of pages and choose, for each round, those that promise the most new entries (#136): `items`, how many to visit in a round (`visits`) and the longest wait for any of them (`maxAgeDays`, 14 by default). It estimates how often each page gets something new and visits where rate times the square of the time since the last visit is largest. In a replay with made-up entries and equal visits, entries were found 12% sooner on average than by visiting in turn, and 64% of them within a day instead of 51%. Every visit keeps the reason it was made. The console has an editor and a history for such lists.
- Where a site shows entries only days after they were published, a list does not spend visits on them before. A list that its visits cannot get through within `maxAgeDays` is refused when it is saved, with the numbers that would do.
- `waymark schedules replay` compares ways to choose the next page on made-up or your own recorded entries, without a browser or a network.
- The reading cadence slows down where a challenge was met, not everywhere the profile goes. A `session.cadence` provider gets `site` and `exit` and may ignore them.
- Results can be handed on as a spreadsheet (#121). Schedules, single runs and insights have an **Export** button in the console, and `format` (`xlsx`, `csv`, `md`, `json`) in the MCP tools `schedules` and `stats` and in `waymark schedules runs` and `waymark stats`. An agent saves rows it collected with `download {action: "table"}`; before, it had to print them. Text from a page never becomes a formula in the file, and files written by Waymark go to the downloads folder only ([docs/downloads.md](docs/downloads.md#tables)).
- Plaza foundation (#125): automations, capability providers and site packs share one package format, a local registry with permission grants, hash-pinned trust for code, updates that show a diff, and rollback. Saved scripts, schedule recipes and workflow plugins are offered as packages unchanged. An agent can search and propose an install over MCP (`plugins` actions `plaza_search`, `plaza_propose`); only a person installs. An installed automation runs over MCP with `plugins` action `run`. Workflow plugins and plaza automations run in one runner with the same guardrails ([docs/plaza.md](docs/plaza.md)).
- Capability plaza (#126): Console → Capabilities lists every slot with its provider in use, built-in alternatives and plaza providers (version, runtime, where data goes). Providers from `examples/plugins/` can be installed, tried on a local sample, put in use without a restart, updated with a diff and rolled back, without editing JSON. A remote provider says so before installing and is never put in use by itself. A provider that fails is answered for by the built-in one, and the slot says which failed and why.
- Site packs (#129): what Waymark knows about a site is a plaza package of data: sign-in probe, named targets with ordered ways to find them, page notes, purposes with several routes (each with its robots.txt result; a disallowed route is off by default), read fields, refusals and an offline fixture. The built-in sign-in recipes now load from packs with no change in behaviour, and a newer pack installed from the plaza replaces a probe without a release. A workflow step can act on a pack's named target; when no way finds it the step fails at once with the pack, its version and the target's name. The bilibili.com and douyin.com packs carry the routes drafted in #139 ([docs/plaza.md](docs/plaza.md#site-packs)).

### Your accounts, on this computer and the next

- A runtime used without the HTTP server now releases its own profile database at close without closing another data folder's store (#114).
- Configure respects names reserved in the trash; imports report busy rows instead of losing changes during a concurrent delete (#114).
- Listing profile cards no longer creates or holds profiles.sqlite open on Windows. A group lookup failure is recorded in the audit log (#114).
- When a browser cannot finish closing, Waymark reports the profile busy and leaves it in settings instead of claiming it was trashed (#114).
- A profile goes on at your other computer (#123): **Keep in sync** in its menu, a folder both computers see, a passphrase once. It is fetched before its browser opens and sent after it closes: cookies, Local Storage, IndexedDB, settings, persona and the list of its extensions, encrypted on your computer with the envelope of a portable backup. WebDAV and S3 work as well, no Waymark server takes part, and it is off until you turn it on for a profile. See `docs/sync.md`.
- While a synced profile is open on one computer, the other answers `PROFILE_SYNC_LOCKED` and names it. If both changed it, both versions are kept and you choose; nothing is overwritten. After a crash this computer's copy is sent only when you say so. `docs/sync.md` says which storages can exclude two computers at once and which cannot.
- `waymark sync status|enable|disable|push|pull|resolve`, `GET /api/sync`, and `sync` for each such profile in the `profiles` list. Turning it on or off, passphrases and choices are for a person. New error codes: `PROFILE_SYNC_LOCKED`, `SYNC_CONFLICT`, `SYNC_NEEDS_PERSON`, `SYNC_OFFLINE`.
- New capability slot `sync.storage` with `sync.storage.folder`, `sync.storage.webdav` and `sync.storage.s3`; each declares its data egress.
- On Linux and macOS a browser that Waymark closes gets up to three seconds to finish. It was killed right after it was asked, and a sign-in of the last half minute could be lost.
- `waymark backup` takes Local Storage of newer Chromes too, which keep it in one file (`Default/LocalStorage`, seen in Chrome 159) instead of a folder.
- Closing the last tab of a profile no longer signs it out. Chrome ends its session with the last window, and sign-ins that a site keeps only for the session went with it; an AI that tidied up its tabs left the person signed out. Waymark now reads them before the last tab closes and gives them back when the profile is used again.
- A profile on a managed-pool node takes its time zone and languages from where that node was measured to leave, not from the country in the provider's label. Before, a label such as `JP` won whenever the domestic and the international echo differed or one of them named no country, so a node that leaves in the United States gave a Japanese profile. The order is now: measured now, measured earlier through the same node, label. `waymark profiles` shows both (`nodeExit`: `match`, `mismatch` or `unknown`), so a wrong label is visible (#179).
- Flags that another country shares are read as that country: the flag of the US Outlying Islands on a node means the United States. The domestic echo's Macau is Macau, not China (#179).
- Reusing a desktop browser's sign-ins finds more and loses less (#87). `waymark cookies sources` finds BrowserClaw (BrowserOS Neo) and, for a running BrowserOS-family browser, the DevTools port it declares in `~/.browseros/config.json`; any running browser is found by its `DevToolsActivePort` file, and a lock a crashed browser left behind no longer reads as "in use". `--from-cdp` takes a site's sign-in hosts with it like `--from-browser`, and a Google import keeps the session cookies on country domains such as `.google.com.sg` that are in the source. Every import says which cookies are bound to the source's fingerprint (`fingerprintBound`), reads back what it wrote and names refused cookies (`rejected`: domain, path, name and reason, never a value). New `--include-storage` (MCP `includeStorage`) with `--from-cdp` copies those sites' localStorage from tabs open in the source, behind the same safety check.
- Built-in sign-in checks for `youtube.com`, `reddit.com` and `weibo.com` (read-only, marked unverified until checked with real accounts). An owner's recipe for `weibo.cn` still wins.
- Session cookies the browser refuses at a restart are no longer swallowed: `auth_status` reports `cookieRestore.rejectedCount` with the names and reasons on every call while it lasts, and the snapshot keeps them instead of losing them at the next save.
- Profiles have a life beyond the settings file (#114). A name is all a new one needs (`waymark profiles --create NAME`, `POST /api/profiles`, the `profiles` tool's `create`, **New account**). Profiles can be copied (settings and group, not sign-ins or the device), put in groups and made from templates. Delete moves a profile to a trash it can be restored from; purge removes it and its folder in two steps, refuses a folder that was swapped or made a link since (`PROFILE_DIR_CHANGED`), and finishes a failed removal at the next start. A profile with open tabs is not deleted (`PROFILE_BUSY`, HTTP 409). Export writes no secret; import is idempotent by `externalId`, and a bad row fails alone ([docs/profiles.md](docs/profiles.md#export-and-import)).
- The first start makes `data/profiles.sqlite` from the profiles of `settings.json` and `electron-settings.json` after the upgrade copy, which is now compared with what it copies. The settings files are not changed, so an older release still reads every profile.
- Which profile setting is exported, copied, changed live or needs a relaunch is one table (`src/core/profileSchema.ts`); `profiles configure`, the settings reload, export, import and templates read it.
- `waymark backup` and `waymark restore` (#116). A backup holds settings, the profile store, secrets, each profile's identity, cookies, Local Storage, IndexedDB and bookmarks, schedules and skills, and never a cache, a lock or a key. `--portable` seals its secrets with a passphrase (PBKDF2-SHA-256, 600,000 iterations) for another computer, where they are sealed again with that computer's key. A restore checks the whole archive first (paths, links, zip bombs, signature, hashes), swaps each part in beside its place and puts everything back on a failure; `--dry-run` says what it would do ([docs/backup.md](docs/backup.md)).
- Extensions per profile (#120). Install a `.zip` or a Chrome Web Store `.crx` once (`waymark profiles --install-extension`, `POST /api/extensions`, the `profiles` tool's `extensions`) and list it in the profiles that should load it (`extensions`). An extension keeps its id when it is installed again, so it keeps its storage. A package that climbs out of its folder, links, is too large or has a bad signature is refused and leaves nothing behind. They run in Google Chrome as well, which no longer takes them from the command line since 137: Waymark hands them over after each start, and says so when Chrome refuses one. Agents may install, remove and assign extensions only after `extensions.agentInstall` is set ([docs/profiles.md](docs/profiles.md#extensions)).
- Saving the access mode, the safety settings or the console settings no longer leaves a proxy login that was typed into the settings file by hand in plain text: those writes now seal it like every other.
- A profile with a sealed proxy login keeps its login when the settings file changes, by hand or by Waymark's own writes; before, the reload put the reference (`{secret:login-…}`) in place of the login and the profile's next start went out with a wrong proxy.
- The **Accounts & proxies** page groups accounts, shows the trash, and has **Copy account**, **Group**, **Export** and **Import**. Its buttons are 44 px on touch screens.
- Profiles that leave from one address are shown as a group in `profiles`, `network` and the console, also when they use different proxy ports (#137). Giving a profile an exit that has as many profiles as `network.maxProfilesPerExit` allows (1 by default) fails with `EXIT_IN_USE`, which names them; another proxy address is asked for its exit first. This computer's own connection is never refused, and setups that share an exit already get a notice and go on.
- An agent can note what it learned about a profile, and the next one can look it up (#110): MCP `profiles` with `remember`, `memory` and `forget`, or **Accounts & proxies → ⋯ → Memory**. Notes, the steps that work, up to 25 facts and an address stay in the profile's folder. Writers at the same time do not lose each other's facts, a text is replaced only by who has seen it (`CONFLICT`, a new error code), and passwords, keys and codes are refused. Nothing of it is sent to an agent that did not ask ([docs/profiles.md](docs/profiles.md#what-is-remembered-about-a-profile)).

### Devices and how a profile behaves

- `waymark doctor fingerprint` says which moments of a navigation it does not look at (#144, #181).
- The last report a page sends when it goes to another site names the profile's time zone, language and cores. Chrome takes the overrides away just before `pagehide`, and sites that report there saw the computer every time (#144).
- A page that comes back out of the cache has the persona from its first moment, also in frames of other sites (#144).
- Chrome and Edge windows no longer show the bar about an unsupported command-line option. It took 56 pixels from every page (47 in Edge), which a site can measure; on a test page it was there in 274 of 274 runs with the option and in none of 253 without (#197). `navigator.webdriver` stays `false`.
- A targeted scroll measures progress inside shadow roots and refuses to send the wheel if its scroller disappears before dispatch (#180).
- Each profile types and points like one person: speed, how long a key is held, how often keys overlap, and how fast and how curved the pointer moves are drawn once from a seed kept with the profile, stay the same across restarts and differ between profiles. The spread comes from published studies of people (168,960 typists, CHI 2018; mouse studies in Soukoreff and MacKenzie, 2004). Profiles you have get habits at their next use. Every number you set wins over them (#180).
- The menu of a profile in the console opens with one line on it: its device and how fast it types, such as "Windows PC · types about 57 wpm" (#180). The note under a new phone account says what sites see and what is still this computer's (#181).
- Keys overlap as they do when a person types: the next one can go down before the last one is up. `browser.typing.overlap` sets how often, 0 turns it off, and a typing model can plan it (#180).
- A pointer move takes its time and number of samples from the distance and the size of the target, where every move had 8 to 20 samples. Pointer models get the `target` size. Steps set in `browser.mouse` stay as they are (#180).
- Typing at the default tier is faster: about 57 words a minute for the median profile, 41 before, and never slower than before. Clicks take as long as they did (#180).
- A phone profile is a whole Android phone and no longer a phone-sized computer: User-Agent, client hints, request headers, `navigator.platform`, cores, memory, touch, screen, orientation, pointer media and connection type come from its template in the page, frames, workers and popups, from the first script on, and stay after a picture, a viewport change, a restart and a crash. Interfaces only a computer's Chrome has are switched off. The doctor fails on any disagreement and names what is still this computer's (graphics, fonts, codecs, sensors that never move); no phone was measured, and it says so (#181).
- In the live view of a phone, a person's mouse press is a touch and their wheel a swipe (#181).
- A tab keeps its time zone and language when another tab of the same site closes. Chrome keeps them per process and dropped them with the tab that had set them first (#144, #181).
- Client hints of a persona have every field Chrome sends: `formFactors` answered an empty list in the page, frames and all three worker kinds, and is now `["Desktop"]` there and in `Sec-CH-UA-Form-Factors`. A Linux persona no longer names a kernel version, which Chrome does not send. A test compares every field, header and worker with the installed Chrome, and reads the fields from its DevTools protocol, so the next one Chrome adds is found there (#144).
- The request that registers a service worker, and each later look for a new version, carry the persona's languages. The browser fetches that script before the worker exists, so no DevTools session reaches it; the browser is now started with the languages. When a profile turns out to leave from a place with other languages, its browser starts once more before any site is opened, and the next start knows them (#144).
- `waymark doctor fingerprint` compares the whole service worker with the page (`service_worker_parity`), and every worker's client hints.
- Window coordinates now come straight from the browser. The local doctor checks all four position getters and reports UA-CH form factors in the document, frame and three worker types (#144).
- New accounts can use a separate anonymous Pixel 5 or Pixel 7 layout with touch. The console labels the layout and the doctor lists host features that are not verified on a phone (#181).
- Named anonymous profiles can opt into Android-sized responsive layouts, touch actions and phone-specific snapshot guidance. This is layout emulation, not an Android browser (#181).
- Filling empty editors skips Backspace. Non-ASCII typing commits through IME. The new scroll slot supports incremental wheel input and JSONL providers (#180).

### For agents: seeing and acting

- A Chinese character or an emoji is entered once, also in an editor whose autosave takes the focus away at that very moment (#180).
- The first snapshot after a navigation costs what the second does: Waymark prepares for it while the page settles, and reads no control before it is asked (#105). `benchmarks/first-snapshot` measures it.
- Back and forward take about 0.05 seconds. A page that came out of Chrome's cache took 8 seconds and was reported as `partial`, and its frames, a sign-in or a captcha among them, were missing from every snapshot: DevTools tells of neither, so Waymark now asks for them.
- Two agents that open the first tab of a Chrome, Edge or Chromium profile at the same moment each get a tab. Both were given the browser's blank start page, and one of them lost its page to the other.
- Agents see the current claim and extraction arguments within the existing tool list limits, without redundant short descriptions (#184).
- Snapshots send arguments instead of the full capture program for every frame and return the document title in the same pass. Reads request text and title together (#105).
- Closing a tab during a frame probe releases pending DevTools sessions exactly once and stops fallback and retry from attaching again (#105).
- A probe no longer reads a sibling frame when two frames look alike and one is changing processes (#105).
- Scrolling with a target holds what scrolls, not the target: in a list that reuses its rows, or when the target leaves the window, the scroll goes on to its end.
- A page text that is shortened once more to fit a reply says where it really ends. Before, reading on with `nextOffset` could skip a few hundred characters.
- Pointer paths, drags and typing share a single browser input executor. Plugins still supply data, not page handles (#202).
- The README's MCP tool table lists the 14 tools it was missing.
- `skills` without a name returns one line for each saved skill, the most used first and with `site` only those for one site; with `name` it returns the text, also without `action`. Before, it sent the details of all, and a name alone was ignored.
- `waymark install-skills`, and a button under **Connected agents**, copy a short skill to Claude Code, Codex, Cursor and Antigravity that teaches them to do more in fewer calls. A copy you edited is left alone.
- `batch` takes `fields` as an object (`{"e4": "Tom"}`) and a single `ref` with `value` in a fill step, as `act` does. Its own error message recommended the first, and it was refused.
- The descriptions of `profiles`, `stats`, `schedules`, `download` and the three old skill tools in the full tool list are shorter; what the tools do is unchanged.
- New safety mode `review-writes`: an agent fills in and clicks about freely, and stops for your yes before it publishes, sends, pays, deletes, grants access or enters a password, or when a site pushes back (#102). The default stays `guard`. You see the text that would go and can change it before you allow it. A question can be answered in the Waymark window, on every page of the console, on a phone, with `waymark confirm` and over HTTP, so a server without a window no longer refuses such acts with `CONFIRM_UNAVAILABLE`. The first answer closes the question everywhere, and no answer is a no. No MCP tool or argument can approve ([docs/shared-control.md](docs/shared-control.md#when-an-act-needs-your-yes)).
- Looking at a page costs one DevTools command instead of five or six (#105). Every probe used to open a session, read the frame tree, make an isolated world, run and detach; an action did that about five times and a waiting `expect` ten times a second. Waymark now keeps one session per tab and one world per document. The session enables nothing in the page, and a tab that is left alone for a minute loses it.
- An action waits once after its input and not twice, and checks its target once and not twice (#101). A click on a page that comes to rest at once is answered about 0.2 seconds earlier. A request the input set off is still waited for, and the next page up to 2 seconds.
- Input is as careful as the page asks for (#101). Pages of this machine (`localhost`, `127.x.x.x`, `*.test`, `file:`, `about:`) are operated briskly, without reaction times and pointer paths; every other site gets the human input it always had, and sign-ins, payments and tabs with an open challenge one more pause. An unknown site is never brisk. If you test bot detection on this machine, give its origin the tier `standard_web` in `browser.inputRules` ([README](README.md#configuration)). The choice is a capability slot, `policy.input`.
- A page cannot see that a snapshot was taken (#103). Refs used to be written into the page as `data-agent-ref`, next to a global; they now live in an isolated world of the document, together with the elements they stand for. A page that watches every attribute, node and text of every frame sees nothing between a snapshot and an action but the input itself.
- An open dialog is the first thing in a snapshot, before the page it covers, and named as such (`[modal dialog active]`). `snapshot` takes `scope: "viewport"` and `maxElements`; what does not fit is counted in `leftOut`, and `rest` fetches it from the same snapshot. `mode` and `depth`, which never did anything, are gone (#103).
- An `alert`, `confirm` or `prompt` that an action opens ends it at once with `UNEXPECTED_DIALOG`, which says what was asked and what was answered. Before, the action succeeded and a side note mentioned it. `onDialog: "accept"` or `"dismiss"` (and `promptText`) says beforehand what to answer, in `act` and in steps of `batch` (#103).
- Text for a field inside a frame goes into that field. When the frame did not begin at the top left corner of the page, the click went to the same place of the page around it, and the text into whatever field was there; the reply said `verified` (#103).
- An act sends less than half as many commands to the browser, 41 instead of 94 in the median of a five-step form (#101): where to point, what kind of control it is and what it holds are one look each.
- Replies in the `core` and `extended` tool profiles have a budget of 24,000 characters (#185). What matters most comes first, `leftOut` names what is missing, and its `rest` fetches it. A connection sets another budget with `?budget=` or `X-Waymark-Budget`, and a call of `snapshot` or `read` with `detail: "brief"` or `"full"` ([docs/tool-profiles.md](docs/tool-profiles.md#how-long-a-reply-may-be)).
- A snapshot in these profiles no longer repeats every line in a `refs` map: 11,004 tokens on six test pages instead of 49,526, with the same refs. If your client reads `refs`, use the `full` profile, whose replies are as they were.
- The ledger notes which options a call used, by name only.
- `read` takes `fields` and `each` and returns values instead of text: title, price and link of every item of a list, or the cells under a table header, without a script in the page (#186). Every value names the element it came from, a missing one is `null` with the reason, and `scrolls` loads lists that grow while you scroll. A page that is made differently now gives the new error `LAYOUT_CHANGED` instead of empty or shifted data ([docs/extract.md](docs/extract.md)).
- The ledger notes what a script given to `evaluate` does (`scriptClass`), without the script. `stats` counts them (`scriptsRun`, `scriptsReadOnly`).
- `scripts synthesize` makes a script out of several runs of a task instead of copying the end of one (#147). It matches the steps by what was done to what, keeps what was the same, turns what differed into named inputs and leaves out detours and second tries. Without `session` it finds the earlier runs itself. No value that was typed is kept: an input has a name, a kind and whether it is required ([docs/scripts.md](docs/scripts.md)).
- A script is trusted once a run on a new tab has reached the end state of its source runs. `state` is `draft`, `validated` or `suspect`; scripts from before are `unknown` and run as they did. When a page has changed, the run stops at that step, says whether anything of it was sent, returns the steps left to do, and the script is held back until `validate` passes.
- `scripts run` and `validate` take `inputs`; a missing one is named before anything is sent. `save` and `synthesize` take `expect`, the end state. In a script saved from now on, `{{name}}` in a step is an input. CLI: `--input NAME=VALUE`, `--validate`, `--expect-text`, and `--source-session` more than once.
- Scripts made from the ledger never found links and lists: they asked for the element's tag (`a`, `select`) where a role was needed, and filled every field with an empty text. Both are fixed.
- `expect` on a `navigate`, `wait`, `read`, `snapshot` or `upload` step of a batch is checked. It was accepted and ignored.
- The README has a table of core and experimental features and a Windows, macOS and Linux maturity table with what CI runs on each (#118).
- A page that Chrome was slow to answer for is usable again as soon as Chrome answers. With many tabs loading on a busy computer, Waymark gave up after six tries, and every read, snapshot and click on that tab then waited until its next navigation, although the page was ready.
- Waymark no longer has Chrome compress what it tells it on the same computer. With ten tabs loading, unpacking that was half of all the work Waymark did.
- An answer from Chrome no longer overtakes the page events sent ahead of it, so an address that a script has just changed is the one the next call sees.

### Staying in control

- Server close waits for the final task state after tab cleanup, so an immediate restart can read it (#175).
- The Node SDK now types tab claims, partial snapshots, extraction rows, dialog choices and the integrated profile actions. Obsolete snapshot fields are gone (#187).
- Draft checks now start together across tabs on the same account and address, so a slow tab does not delay each following check (#187).
- Starting again after a busy port no longer leaves the failed server's access database or notification listeners attached (#111).
- Queued notifications and retries stop once their channel is removed or replaced, or Waymark closes. Completed waits no longer retain abort listeners (#111).
- Live control now blocks AI writes on user tabs as well as task tabs. Disconnecting never drops a later console takeover (#175).
- Draft checks now cover child frames, keep form state out of named page properties and warn when a document does not answer (#187).
- The console on a phone: every button, field and list is at least 44 px high, and fields no longer make the phone zoom. `tests/console_tour_e2e.ts` opens every page with data on a phone and a desktop, in Chinese and English, and fails on anything that runs out of the window or is too small.
- A question before publishing waits 90 seconds instead of 30, which is time enough to answer it on a phone.
- Live view now shares one connection for pictures and input. Follow popups, switch tabs, watch up to four profiles, or take over one tab. Use Arrange windows in the console or `windows` with `action: "arrange"` to tile desktop and external Chromium windows (#109).
- Live view streams manual drags as you move. The picture updates before release. Interrupted drags release the original target and ask you to check the page. The ledger stores counts only (#200).
- Buttons on the console's accounts page are at least 44 pixels high on a touch screen.
- Waymark can reach you when you are away from the computer (#111). Paste the address of a Feishu, DingTalk, WeCom, Slack, Discord or Bark bot, or of your own server, under **Settings → While your AI works**. It then sends a message when an AI waits for a sign-in, a CAPTCHA or an approval, when a schedule did not succeed, and when a network exit or an account was paused: names and reasons, never page content, and once for each trouble. Off until an address is added. Addresses are sealed, private networks are refused, and a refusal inside a "200 OK" counts as one ([docs/notifications.md](docs/notifications.md)). `POST /api/notifications/test` now also reports on the channels; the sender is the new plugin slot `notifier`.
- A batch, action, page script or navigation that began before you paused, took over a tab or task, or pressed emergency stop no longer goes on after you give control back (#175). It used to overwrite what you had edited meanwhile and report `ok: true`. It now ends with the new code `CONTROL_CHANGED` (CLI exit code 6), which says what you did and that a fresh snapshot is needed. `PAUSED` still means paused now. Declarative workflows and schedule recipes stop the same way.
- The safety check knows more of what a page is about to do: a form that posts, a field that sends on Enter, an image button, what lies on top of the point to be clicked, and a page that says the site is limiting access. Such a page is noted in the ledger once as `safety.site_risk` and slows the profile down. "Close" further on in the label of a payment button, or beside a label that says delete, no longer counts as a way back.
- Tasks that share an account no longer overwrite each other (#187). In a real browser two tasks could lose an edit of one draft, publish one post twice, pay for a basket the other had emptied, and sign each other out. Now a form with unsaved input belongs to the task that wrote it, an act that rests on what another task has changed is stopped with `CHANGED_BY_OTHER_TASK` and what changed and by whom, and a sign-out waits until the others have ended. Reading is free, and tasks on different drafts, posts or list entries do not wait. A task can claim more by name with `tabs` (`action: "claim"`, `object`, `covers`); all of it ends with the task or ten minutes after its last call. You see it on **Home** and with `waymark claims`, can take it over, and are never held up yourself ([docs/shared-control.md](docs/shared-control.md#when-tasks-share-an-account)).
- A script can name its job (`?job=NAME`, `X-Waymark-Job`, `waymark --job NAME`, `WAYMARK_JOB`), so that calls over many connections are one task (#187).
- When a person hands a tab back and its challenge is still there, the next look at the page says so. Before, an unchanged page was not looked at again and the agent was told nothing (#150).
- `npm run bench:challenge` measures how one-time-code pages and challenges are told apart on 400 generated pages in four languages, the local solvers at first try, and what reaches a site when a person takes over. It fails when more one-time-code pages are taken for a challenge than at the last release ([benchmarks/challenge](benchmarks/challenge/README.md), #150).
- Console languages are one file each (`src/app/shell/i18n/<locale>.json`), and only the language in use is loaded. Traditional Chinese (`zh-TW`) is new. Japanese, Korean, Spanish, French, German and Portuguese no longer show English for the 0.9 console, the schedule, network and insights pages, the legacy agents and insights pages, the password window, the confirmation pill, page dialogs, the co-pilot view and the help card: all 1,297 messages are translated. The password window, which knew only Chinese and English, follows the console language. `npm test` finds every shell and web file by itself and fails for a visible string without a key or a language that lacks one (#122).
- A catalog for a language written right to left sets `dir="rtl"` on the page (#122).
- Packages can add metric, settings and link cards to the console as data; markup in a card is shown as text (#122).

### Starting, updating and staying up

- Tabs that come back after an update still belong to the agent that opened them.
- Profile report checks now cover both an unknown and a newer local Chrome version without depending on the host installation (#99).
- Windows checks close parked browsers and schedule stores before removing their folders and verify replaced profile paths with an unprivileged directory junction (#89, #114).
- An update no longer closes the Chrome, Edge or Chromium windows of a server-mode instance (#142). Open pages, typed text, running scripts and sign-ins that live only in memory go on in the new release; tabs keep their ids and owners, and a client's next call works in the MCP session it had. `scripts/upgrade_windows.py` decides per profile and lists each browser as `handed_over`, or as `restarted` with the reason. Unsaved text in a tab that stays open no longer blocks an update. If the update fails, the old release takes the browser back.
- A profile with a Persona stands still during the handover, so no script runs and no request leaves before the Persona is back. Profiles behind the managed pool or a proxy with a password, desktop tabs, running downloads and changed settings still mean a restart, and the reason says so.
- `GET /api/restart` answers with `handover`: what each browser would do, what still blocks, and what became of the last one. `POST /api/restart/quit` takes `handover` and `seconds`. A browser that nobody takes over in that time closes the ordinary way, and none is left behind when one of the processes is killed.
- A call that a restart cuts off ends with `CONNECTION_LOST` and `mayHaveTakenEffect` instead of a message from inside the browser library.
- A start is no longer refused because Windows or macOS gave the process number in an old lock file to another program (#119). Waymark compares that program's start with the time of the lock, which also works for locks of earlier releases, and takes the folder when the program is newer. The start time is read only when a running program has the number, so an ordinary start is as fast as before. When the folder is really in use, the error names the program and since when it runs; options are left out, as they may hold a password.
- `waymark stop` asks the app to close and waits up to 20 seconds, so Chrome writes its cookies and the lock is released. It used to end the whole process tree at once on Windows. An app that does not close is still ended by force, and the command says so. A program that merely got the number of an app that is gone is left alone.
- A computer that pages is no longer taken for one that slept (#176). After a gap in its heartbeat Waymark asks the system whether it slept (Linux: the clock that stops during sleep; macOS: the time of the last wake; Windows: the Kernel-Power entries) and restarts nothing without a yes. Before, every call was refused with "resuming after OS sleep", and a second browser was started on a computer that had no memory left. The ledger notes such a stretch as `system/stalled` with the time lost and the free memory, and idle profiles are parked at once when memory is short.
- Calls that arrive while Waymark resumes after a real sleep wait up to 15 seconds for it instead of failing.
- New error code `HOST_STARVED` (exit code 7): the computer gave Waymark no time, so a timeout, a lost connection or a refusal says nothing about the page. The message names the free memory when that is what is short; `failedAs` keeps the original code, and `retryAfter`, `lostMs` and what is known about the step come with it.
- A pause between two calls of the Python SDK no longer makes the next one fail (#177). Waymark now keeps an idle connection for 60 seconds instead of Node's 5, and the SDK replaces one that is past the limit the server announced, or already closed, before it writes anything, also with older servers.
- When a connection ends after a request was sent, the SDK and the command line say so (`CONNECTION_LOST`, "may or may not have run") instead of telling you to start a Waymark that is running. `waymark mcp --autostart` no longer sends such a request a second time.
- Every cache of a browser profile has a limit, 100 MB by default (`browser.hygiene.diskCacheBytes`, `0` for none), in the desktop app and in all engines (#89). A cache that is far over it when its browser closes, because it grew earlier or the browser does not hold it to the limit, is emptied. `browser.hygiene.trimCacheOnPark` empties the caches of parked profiles; it is off by default.
- All screenshots of the ledger together take at most 2 GB (`audit.maxScreenshotBytes`, `0` for no limit); the oldest go first. Whatever a limit or an age removes, the ledger now says so (`audit.retention`), with the count and the setting (#89).
- `scripts/rollout_windows.py prune --keep N` removes old releases and rollback records, with `--dry-run`. A release that is installed, can be rolled back to, answers on a port, runs in any process or starts an instance is never touched, and the data in an old release folder stays (#89).
- `app.log` moves on at 10 MB, with three older ones kept, at a start and while the app runs (#89).
- One list says what is a cache in a profile (`src/core/state/profileCaches.json`). Trimming and the copy an upgrade makes use it; backup and sync can import it.
- Unattended Windows upgrades no longer leave a firewall dialog on the desktop (#190). Before a new desktop release first starts, its `electron.exe` gets inbound rules in the group `Waymark`: the decision made for the release it replaces, or Block when there is none (the control server is loopback only). Rules of removed releases are deleted, only those of the group. Without elevation the upgrade says the rules were not created and goes on. `scripts/windows_firewall.py udp` shows which process holds the non-loopback UDP sockets ([docs/rollout-routing.md](docs/rollout-routing.md#windows-firewall-and-new-releases)).
- One update for every Waymark on a machine (#49): `scripts/update_fleet.py --to RELEASE --apply` upgrades each managed instance (or each `--instance`), closes earlier side-by-side generations once their work is done through `/api/restart`, gives each `--venv` the release's CLI, and prints one table: updated, waiting for work to finish, or blocked and why. Closed generations are retired in `rollout.sqlite`: their pins are pruned and no session is routed to a dead port again. `waymark doctor` finds MCP clients registered with another instance by itself, reading only the address of each registration ([docs/rollout-routing.md](docs/rollout-routing.md#one-update-for-the-whole-machine)).
- Engines come from one declarative registry (#99). Where Chrome, Edge, Chromium, Camoufox and Firefox are installed, their versions and what they can do are read in one place instead of four; a version is probed once per binary and again only when the file changes. Camoufox and Firefox Personas carry the installed engine's version in their User-Agent instead of a fixed Firefox 136. `waymark doctor` lists the engines with their versions and flags a Chromium-family engine two or more majors behind the local Chrome; the profile listing says `identity.engineFreshness`.
- New setting `browser.kernel`: a patched Chromium kernel you supply (for example a Moltskin build) for profiles with engine `chromium`, pinned by its SHA-256. Waymark downloads nothing, refuses a kernel without a matching hash, passes only the switches the kernel itself names for the capabilities it reports, and leaves out the Persona scripts those capabilities cover ([docs/profiles.md](docs/profiles.md#engines-and-a-patched-kernel)).
- Gates that keep the lists true (#117). Two new architecture gates: a settings file is written only through `src/core/secrets/`, which seals proxy logins first (`no-plaintext-secret-write`), and only the stores in `SQLITE_STORES` open SQLite (`no-raw-sqlite-outside-stores`). New contract tests: every field of the profile field table survives create, update, duplicate, trash, restore, export and import as the table says; the MCP server and `package-lock.json` report the version of `package.json`; the MCP tool table of the README lists every registered tool; every repository path the documentation names in backticks exists. The gates that existed (route and tool policies, versions of the launcher and CLI, error codes and exit codes, the state registry) are listed in [docs/architecture.md](docs/architecture.md).
- `waymark verify [--offline] [--report-dir]` checks a running Waymark in under a minute: doctor, two-profile cookie and storage isolation, the security posture visible from outside (rebound Host, cross-site Origin, non-JSON writes, framing, the untrusted-content envelope) and the `demo --auto` takeover replay. It writes `verify-report.json` and `verify-report.md`, with what it could not check under `not_verified` (#118).
- `npm test` runs `tests/security_posture.test.ts`, which checks the boundary Waymark promises: Host and Origin refusals, JSON-only writes, no framing, the envelope nonce, the upload allowlist, download quarantine, the `evaluate` scope and local previews (#118).

### For programs and experiments

- The local experiment probe requests the ordinary web tier instead of measuring the fixture shortcut. Target runs keep their configured policy (#199).
- Playwright and other DevTools programs can work in a signed-in profile (#106): `with client.cdp_lease(profile="work") as cdp_url:` in the Python SDK, or `POST /api/profiles/:name/cdp-lease`. The address is secret, takes one client on this computer, ends with the block, after an hour at the latest unless you ask for more, and its port closes with it. Nothing has to be signed in again and no profile folder copied ([docs/external-programs.md](docs/external-programs.md)).
- The person sees such a program as a task and can stop it there. While they hold a tab, its steps in that tab fail with `HUMAN_TAKEOVER` and it hears nothing of the page. Closed address schemes, the upload folders, token scopes and the profile's identity hold as they do for agents. The ledger names what was done (`cdp.external.*`) without typed text, keys, positions, scripts or file names.
- Errors of the HTTP API raised by the Python SDK carry the app's `code` and `data` for every status, not only for 401 and 403.
- New profile setting `isolation` for runs whose network belongs to the caller, such as an evaluation harness (#155). `serviceWorkers: "block"` refuses Service Worker registration and makes requests skip workers registered before, so request interception sees all of them; `extraArgs` takes launch switches from an allow-list, starting with `--proxy-bypass-list=<-loopback>` so loopback traffic also goes through the configured proxy. Off by default, also as `browser.isolation` for every profile; the desktop app's own Electron tabs are not changed. `waymark status` shows the effective values ([docs/profiles.md](docs/profiles.md#isolated-runs-isolation)).
- The `npm/` source directory now includes an SDK for Node.js and TypeScript (#107): `import { WaymarkClient }` or `require`, with types and without dependencies. It finds the running Waymark, its session and its token as the command line and the Python SDK do, and what is refused has a class, a code and a hint (`PausedError`, `StaleRefError`, `NotRunningError`, ...). `connectProfileCdp` for Playwright and Stagehand is not in it yet; it waits for the governed DevTools lease (#106) ([npm/README.md](npm/README.md#use-it-from-a-program)).
- The Node.js SDK leases a signed-in profile to Playwright, Puppeteer or Stagehand: `await client.cdpLease('work')` (#107, #106).
- Waymark keeps a network record: what sites received from the browser and what they answered, on this computer only (#196). Every request of every tab, frame, worker and WebSocket, with what the page sent, and the body of every refused answer; before, the reason of a 403 was gone with the page. Passwords, cookies, credentials and one-time links are masked before anything is written, by name and, wherever they turn up again, by value. It uses the DevTools events that were there already: nothing is put into the page. 14 days or 512 MB; `netlog.enabled: false` turns it off ([docs/network-record.md](docs/network-record.md)).
- `waymark requests`, and the actions `requests`, `request`, `site`, `keep` and `har` of the MCP tool `audit`: what an action set off, what was refused and why, who got which data and which values of this device, the difference between two visits, a HAR file. `discover` finds them; no tool list grew.
- `waymark requests keep "*.example.com" --profile NAME` keeps the JSON that pages load, so that one visit can be parsed as often as you like and no second request is sent (#140). Answers of sign-in and payment addresses are never kept, and a profile that may be signed in needs the owner's `netlog.keepSignedIn`.
- In anonymous profiles, `waymark requests keep --profile NAME --reads on` records what scripts read from the browser (canvas, WebGL, fonts, audio, navigator, listeners), by script. It is refused for all other profiles, because a site can notice it.
- `waymark experiment` switches Waymark's layers one at a time on a local test site and counts what the site notices: start options, the DevTools proxy, each part of a Persona, focus emulation, pointer and typing models, engine, release (#199). Runs are seeded, shuffled and stored in `data/experiments/`. It never repeats a sign-in ([docs/experiments.md](docs/experiments.md)).
- Text typed by ref into a field of a frame arrives. The click went to the field's place in its frame as if that were its place in the page and missed it, in every iframe, and the act answered `sent` (#108).
- `npm run bench:control` runs hard pages (frames of other sites, shadow DOM, file inputs, dialogs, windows, downloads, editors, drags, slow pages) and compares pointer, key and wheel events with published figures about people and with Playwright alone. Offline, without a model ([benchmarks/control-suite](benchmarks/control-suite/README.md), #108).
- `npm run bench:concurrency` runs a matrix of agents, ledger sizes, loads and engines on clean processes, a run of days that goes on after an interruption, and faults with a count of lost and repeated work ([benchmarks/concurrency](benchmarks/concurrency/README.md), #149).
- The benchmark harnesses for representation size (#156) and paid-usage ablation (#146) are part of the repository; `npm run test:bench` runs their tests. The token benchmark's tiers now all do the same task, checked by what the server received, and its script is induced from other runs than the measured ones.

## v0.32.0 - Devices that agree with themselves, actions that say what became of them, and many tabs at once

Read before upgrading
- Profiles that present a Persona change once: the User-Agent has Chrome's reduced form (`Chrome/159.0.0.0`), memory is this machine's, and the taskbar is no longer subtracted from the screen's available height. The card, screen size, cores, languages and time zone they had stay. Their windows open at the Persona's own scale and may look larger or smaller than before.

- Text typed with a line break into a box that sends on Enter was sent twice: the empty box counted as text that had not arrived. Waymark now enters text again only when every line break is still in the box, and gives a box that shows its value late up to 0.4 seconds.
- Sign-ins in Chrome, Edge and Chromium can survive a restart where Windows cannot encrypt cookies (#143). With `WAYMARK_KEY_BACKEND=file`, Waymark keeps the cookies of these profiles itself, sealed, and gives them back before the first page loads. Before, it only warned ([docs/secret-store.md](docs/secret-store.md#when-windows-cannot-encrypt-cookies)).
- Clients that Waymark sets up load the `extended` tool profile. Existing registrations are not changed and still get every tool. `waymark --url` and `WAYMARK_URL` accept an address with `?profile=` (#184).
- New MCP tool `discover` in the `core` and `extended` profiles: it names the tools the list leaves out, finds them in English or Chinese, shows the fields of one, and calls it with the rights, checks, time limit and ledger entry of a direct call. Scripts, cookies, profiles and settings have to be loaded first and are called under their own name ([docs/tool-profiles.md](docs/tool-profiles.md#tools-on-demand)).
- The `core` and `extended` tool lists are more than a fifth shorter, and a test holds each to a budget. `full` is word for word what it was.
- An action says what became of it, and not only that its input was sent (#183). `outcome` is `verified` (a check passed), `observed` (the page changed), `sent` (nothing to be seen), `failed` (the page does not hold the value, or what you expected did not show) or `unknown` (the connection or the time ended after something had been sent; look before repeating). `ok` keeps its meaning. A step of a batch that `failed` ends the batch unless `stopOnFailure` is false. A password is compared inside the page and never returned.
- Agents work in many tabs of an external Chrome or Edge at once (#182). All of them, and those of the server mode, shared one input lock, so typing into ten tabs took ten times as long as into one. A tab is now locked by itself; only acts that use the system clipboard, and pages without focus emulation (Firefox, Camoufox), still take turns. Tabs are no longer brought to the front for each action. An action that had to wait says for what and how long (`inputLock`), and the ledger names the locks it held.
- An action names the tab it opened (`opened`) also when that site takes long to answer. Such a tab was left out before, as it exists only after the first answer; the browser announces it at the click, and Waymark now waits up to 3 seconds for an announced one (#182).
- `press` with `Ctrl+C`, `Cmd+V` and other short names takes its turn at the clipboard like `Control+C` does.
- A Persona is applied by the engine instead of by script, and its surfaces no longer contradict one another (#144). A page finds no replaced browser function except WebGL's `getParameter`, where it found 19 before. A new profile gets a graphics card of this machine's own architecture, so WebGL and WebGPU agree; before, an NVIDIA machine could present an Intel card beside an NVIDIA WebGPU adapter. Details in [docs/profiles.md](docs/profiles.md#identity-persona-or-host).
- New profile setting `device`: choose the card, screen, cores and memory a profile presents, one value or a list to draw from, and let an anonymous profile change its device with its exit, at every start or after a time (`change`). A new device starts without the old cookies. `seed` makes the draws repeatable, `unchecked` and `apply: "script"` are for experiments, and the ledger's `persona.applied` records the device shown. Signed-in profiles keep theirs. Also `waymark profiles --device` and MCP `profiles` ([docs/profiles.md](docs/profiles.md#choosing-the-device-and-when-it-changes)).
- Shared workers told this machine's cores and languages, because Playwright detaches from them and Chrome then drops the overrides. They tell the Persona's now.
- Wheel events in a profile with a `devicePixelRatio` other than 1 are as long as the distance scrolled; at 1.5 they were a third shorter.
- `waymark doctor fingerprint` also checks replaced browser functions, WebGL against WebGPU, shared workers, request headers, the window against the screen, and the screen and DPR of cross-site frames.
- Taking a picture no longer costs a page the screen of its Persona (#178). About two seconds after a page had loaded, the ledger's picture or any other short DevTools session made it see the machine's own screen (800x600 divided by the DPR without a window), with `resize` events. One DevTools session now holds a tab's identity and takes the pictures for everyone: the ledger, the `screenshot` tool, the challenge solvers and the live view, in Chrome, Edge and the desktop app's own tabs. A page that watches its screen, size, focus and document notices none of them, except a `fullPage` picture of a page longer than its window, which has to be laid out anew.
- A new browser window is never larger than the Persona's screen.
- `waymark doctor fingerprint` measures after a snapshot and a picture, as a site would.
- `navigator.geolocation` has a city for 55 countries, Vietnam, Thailand, Brazil and India among them; it had twelve.
- A profile that starts again right after it was closed waits up to 2.4 seconds for Windows to release its folder, where it gave up after 0.3 seconds with `RESULT_CODE_PROFILE_IN_USE`.

## v0.31.0 - A live proxy pool, and upgrades that account for everything stored

Read before upgrading
- The first start copies what people would miss (settings, accounts, cookies, proxies, schedules, tokens, skills) to `data/state-backups/` and brings `network/assignments.json` to a new form. To go back to 0.30, use the copy; `upgrade_windows.py` does that by itself when an upgrade fails.

- Everything Waymark keeps on disk is in one list, `src/core/state/registry.ts`, with its place and the number of its form. At the start after an upgrade Waymark makes a copy, brings older files to the new form, and counts before and after; if something is missing, the copy goes back and the start stops. Data written by a newer release in a form this one does not know stops the start instead of being damaged. The last five copies are kept. See [docs/local-data.md](docs/local-data.md#upgrades).
- `upgrade_windows.py` compares the number of everything stored, for cookies per account, instead of schedules and profiles only, and rolls back on any loss. When an upgrade fails, files the new release had changed go back to their old form as well; before, an instance whose data stayed in place kept them.
- New MCP tool `instance` (read only): `stored` lists what Waymark keeps, where and how much, and past upgrades; `health` is `GET /api/health`. `GET /api/state` and the settings section **History & storage** show the same.
- The proxy pool changes while Waymark runs. Subscriptions and single nodes are added and removed, and each profile is given a node, a region (`region:US`) or the fastest one, from the new console page **Accounts & proxies**, the MCP tool `network` or `POST /api/network`. Moving a profile inside the pool keeps its tabs and cuts its old connections; other profiles notice nothing. Before, every change needed an edit of the settings file and a restart, and `profiles` with `action: "pool"` answered with the profile list ([docs/proxy.md](docs/proxy.md)).
- New MCP tool `schedules` for everything the console's schedules can do. `profiles` gains `delete`, `migrate` and `reset_breaker`. A test now asks of every API route how an AI does the same over MCP, or why it does not.
- `?pace=fast` on the MCP address, or `X-Waymark-Pace: fast`, leaves out the human reaction times for one connection ([docs/tool-profiles.md](docs/tool-profiles.md#pace)). The default is unchanged.
- `?changes=off` and `X-Waymark-Changes` take effect. The server dropped them from every real connection since they were introduced in 0.30.0.
- The console no longer hangs from the seventh tab on. Every tab held a connection of its own for live updates, and a browser opens six to one address; now all tabs share one.
- The proxy core installs on Windows when Waymark is started from Git Bash, where `tar.exe` was GNU tar and could not read the archive.
- Two providers with a node of the same name no longer hide one another: the second gets a number.
- Settings are in five sections instead of one page of five screens, and say what they do in plain words. Accounts moved to their own page; the old address leads there.
- A background tab in the desktop window renders like the one on screen while an agent uses it, and for 60 seconds after its last call. Before, Chromium gave a hidden page on which anything moved about one frame a second, although it reported `visible`, so a result list built from `requestAnimationFrame` or `IntersectionObserver` stayed empty until the tab was activated. The tab is not shown, focused or resized, and `activate` before reading is no longer needed. Background tabs that no agent uses rest as before (#172).
- A schedule can run a trusted workflow module: `"module": "<workflow id>"` in place of `url`. What the module returns is kept in the run history (`result`, `rows`; up to 256 KB) and shown as a table in the console, and an error it throws marks the run as failed. The module's hash must be in `ecosystem.trustedModules`; it is checked when the plan is saved or enabled and before every run, and an untrusted or changed module is refused with `CODE_NOT_TRUSTED`. Its navigations wait for their turn on a site and a site that pushes back rests for all schedules, with `SITE_PUSHBACK` or `SITE_COOLDOWN` for the module to catch. `limitMinutes` sets the time limit (1 to 120, default 15). `waymark schedules runs ID --run RUN_ID` and `GET /api/schedules/:id/runs/:run` read one run in full. Making, changing or running such a plan takes the `admin` scope. Remove module plans before you go back to 0.30.0 or earlier: those versions stop running all schedules when they meet a plan without a `url` (#173).

## v0.30.0 - Reliable actions, fuller perception, and a guarded local port

Read before upgrading
- Schedules visit one site at a time, at least 45 s apart. Recreate pools of more than about 31 members made earlier (#134).
- Stored proxy passwords, feeds, nodes and session cookies are sealed with a key the operating system keeps. 0.29 cannot read them: to go back, restore the backup made before the upgrade. A Linux server without a keyring keeps no session cookies unless `libsecret-tools` is installed or `WAYMARK_KEY_BACKEND=file` is set (#113).
- Requests a web page could make (foreign origin, DNS rebinding) are refused. Local programs work as before; token access is opt-in (#112).
- `waymark setup` installs only verified releases. 0.29 and earlier need `--allow-unverified` (#115).

- `upgrade_windows.py` upgrades desktop instances older than 0.23. A release without a schedules API counts as one without schedules, and when the API does not say whether the instance is the desktop app, the process that runs it does, then its config. Before, the upgrade stopped at "Cannot read schedules", and the plan showed `mode: server`, which would have restarted a desktop as a server (#168).
- `upgrade_windows.py` works for an administrator who upgrades the desktop instance of another signed-in user, from an SSH session too. The new release starts as the owner of the running process, not as the administrator. The rehearsal runs in the instance's `~/.waymark` with inherited permissions, not in a temporary folder that only its maker can open. When nothing was written to the log, the error says how the release was launched and what Task Scheduler answered (#169).
- A profile is recycled for `excess_renderers` only when renderers that no tab, frame or worker uses stay open. The surfaces a browser opens for itself were counted as well, seven of them next to one tab on Windows, so a fresh profile could be closed. They no longer count in `processCounts.Tab` of `/api/health` or towards `maxRenderersPerShard` either. The service worker of a frame on another origin is no longer closed as an orphan (#171).
- A slider, ordered-click or text-image challenge that renders inside a frame after the first look is recognised on the next call. Before, the job stayed `interactive` without a local attempt, because only changes of the top document led to another look. A frame that did not answer in time is asked again. A job that waits for a person gets the right kind, but no automatic attempt (#170).

Access to the local control plane (#112, [docs/access.md](docs/access.md))
- Requests that only a web page can make are refused on every path and in every mode: a foreign `Origin` (also on `/health` and other GET requests, which used to be answered), `Sec-Fetch-Site: cross-site` or `same-site`, and a foreign `Host`. Programs send none of these and notice nothing.
- Pages in Electron tabs cannot connect to Waymark's own ports at all: control port, proxy bridges, pool and DevTools, also from frames, workers, WebSockets and redirects. `network.blockLoopback` with `network.allowLoopbackPorts` closes the other loopback ports too.
- `waymark tokens enable` (`access.mode: "token"`) requires a token for everything but the health probes. The command line, the SDK, `waymark mcp` and the desktop window find theirs by themselves. The default, `legacy-loopback`, is what every version did before; an upgrade changes nothing.
- `waymark tokens create --scopes read,act --profiles work --ttl 7d` makes a token with limits, checked where tabs, profiles, cookies, downloads, challenges, schedules and ledger entries are resolved. Refusals answer 403 `ACCESS_DENIED` and are in the ledger as `access.denied`. `waymark tokens revoke ID` ends a token and its open sessions.
- `/health?challenge=...` proves which Waymark answers, and clients check it before they send a token.
- Connecting an MCP client from the console in token mode registers `waymark mcp` instead of the address, so no token is written into the client's files.

Tool profiles and the MCP contract (#104, [docs/tool-profiles.md](docs/tool-profiles.md))
- A client can load fewer tools: `/mcp?profile=core` (13 tools, a list 59% smaller) or `extended` (25, 37% smaller, recommended for coding agents), the header `X-Waymark-Tool-Profile`, or `waymark mcp --profile`. A client that asks for nothing gets `full`, whose 36 tools are described word for word as before.
- `skills` with `action` `list`, `get`, `save` or `mark_run` stands for `list_skills`, `save_skill` and `mark_skill_run` in the smaller profiles. The old names stay in `full`.
- `serverInfo.version` is the version of the build; it had said 0.19.2 since that release.
- Page text returned by tools is labelled with the origin of the page it came from (`origin=https://example.com`). It always said `origin=local-waymark`, which now stands only for what Waymark itself says.
- `waymark ui --focus-policy` works. It went to the `ui_config` tool, which refuses that setting because it is the person's, and now goes to the settings route.
- `waymark doctor --mcp-endpoint` takes an address with `?profile=extended`, `?agent=codex` or `&window=...`. Any other query is refused as before.
- `npm run bench:tokens` reports the size of the tool list per profile; `-- --schemas` measures only that, without a browser.

Actions and tabs
- An upload through a target query waits for the file picker as one through a `ref` does: until the request's `browser.actionTimeoutMs` is spent, instead of 250 ms after the click. The wait ends at once when the call is cancelled, the tab closes or the caller loses the tab, and a picker that opens after that is given to no other request. Ordinary clicks wait no longer than before (#158).
- `act select` by `selector`, `text` or `find` runs the same code as by `ref`, so it works on a native `<select>` too. A label stands for its field. Picking an option no longer writes a marker attribute into the page (#152).
- `navigate` and `read` with `url` close the tab they opened for a task when its address does not load, as `tabs new` does, and "current" is again the tab it was before. The result says `closed: true`. `keepOnError: true` (CLI `--keep-on-error`) keeps the tab, which is then marked for `tabs close {filter:{error:true}}`. Tabs that were already open, that a person took over, or that belong to no task stay (#160).
- The loop guard counts repeats without progress for each document. One scroll on each of many pages in a tab is no longer refused with `LOOP_DETECTED`. Repeats within one document, cycles between two pages and a click that only loads the same page again are refused as before (#133).
- Schedules visit one site (an origin through one network exit) one at a time, at least 45 s apart plus a random share. This holds for every schedule, not only for groups. A manual run may start without the gap, but not while the site is being visited (#134).
- `schedules pool` gives each member its own minute in the period, frozen in the track, and reports the last one as `spreadMinutes`. A pool that does not fit is refused with the largest size that does. `schedules track` refuses plans that share one start time when too many samples would be late. Results of a round are ready after the last member's deadline. Groups made before keep one shared time for all members and are now visited one a minute: above about 30 members the later samples miss the deadline, so make such a group again with `schedules pool` (#134).
- After a challenge, a sign-in page, 403 or 429, schedules for that site rest for an hour, or until the round of the group is over. Slots in between are recorded as `skipped` with `site_cooldown` and are not opened. Run records now give the reason a collection stopped. `navigate` returns `httpStatus` for an answer of 400 or above (#134).
- The `PAGE_CLOSED` message, and the note about a tab opened in place of a closed one, quote the tab's title without a run of invisible characters in front and at most 120 characters of it. Emoji sequences, right-to-left text and combining marks stay as they are. `lastTitle` in the error data is still the exact title (#159).
- `act scroll` without a target reports how far it moved what is under the pointer (`scrolled`), also inside a container, a shadow root or a frame. The loop guard counts that movement as progress, so a list that scrolls inside the page is no longer refused with `LOOP_DETECTED` at the fifth step. A container at its end is still refused (#163).
- Checks on the action side see open shadow roots as `snapshot` does: `expect` text and selectors, the options `act select` picks from (also when their list lives in another shadow root), `readyWhen: {readable: true}`, a key sent to a `selector` or `text`, the choice between Enter and Shift+Enter while suggestions are open, and the text the loop guard compares. `act select` by `selector`, `text` or `find` works on a control inside a shadow root instead of failing with `TARGET_DRIFT` (#164).
- `act click` and `batch` click steps take `button: "right"` (CLI `click --button right`) to open a page's own context menu, by `ref`, query or viewport point. The safety gate checks it like any click, and previews, confirmations and the ledger name the button. An unknown button is refused with `USAGE`, and a pointer provider that cannot press it with `UNSUPPORTED`; neither turns into a left click. The desktop window does not open its native menu for an agent's right click (#157).
- `act` and `batch` take `changes: false`: after the action the page is not captured again and no ref attribute is written. A connection sets its default with `?changes=off` on the MCP URL or the `X-Waymark-Changes: off` header. The loop guard still sees progress; it then compares the state of the controls (#154).
- `act`, `batch`, `wait` and `navigate` take a deadline of their own, `deadlineMs` (from now) or `deadlineAt` (a point in time). Every wait inside the call keeps to the time left, and nothing is sent after it. The call then fails with `TIMEOUT` and says in `dispatched` whether `none`, `part` or `all` of it had been sent, or `unknown`; a batch stops at that step (#154).
- The pauses between the steps of a `batch`, and of a `wait_jitter` without `ms`, come from the pacing slot as the kinds `batch-step` and `requested-wait`. `action.pacing.off` now removes them too. The built-in model draws them as before (`browser.pacing.batchGapMs`, median 240 ms, 110-680 ms) and takes a `seed`, with which the same place in a run always gets the same delay. A pacing plugin is now asked for these kinds as well. The batch result reports the sampled pause (`jitterMs`) and the time it took (`sleptMs`) per step, and their sums in `pauses` (#153).
- The `Page:` line at the top of a snapshot leaves out a run of invisible characters in front of the title and quotes at most 120 characters of it, as the `PAGE_CLOSED` message does. The `title` field of the result is still exact (#165).
- The Electron release check (`npm run test:electron:isolated`) expects what the app does since agents may no longer open the cockpit: the navigation is refused with `ACTION_DENIED` and the tab stays where it was. It used to take the refusal for a navigation result without a `challenge` field (#166).
- With `WAYMARK_LEGACY_DRIVER=1`, where the window cannot mirror other browsers, an automatic engine choice means the tabs of the window even when Chrome or Edge is installed. Before, `tabs active` reported success while the window kept its old tab. When a profile names another browser and the window has no tab for its page, `tabs active` says so in `note` (#167).

Perception
- A ref never moves to another element. Ref numbers now go up for the life of a tab instead of starting again at e1 in every document, copies of an element get a ref of their own, and an old ref fails with `STALE_REF`. An idle visit that comes back to a rebuilt page no longer puts the old refs on the elements in the same places (#74).
- Idle behaviour does not leave a page the agent has acted on, so a view switched without changing the address stays as it is (#74).
- `snapshot` lists controls that declare nothing: bare `div`/`span` buttons, custom dropdowns and their options, and tiles, as `clickable "…"`. They are found by structure (press listeners read over CDP, focusability, the edge where the cursor becomes a pointer, and a hit test), not by words, class names or sites. `contenteditable` without a value is an editor like any other, and editors show their text or placeholder; the text is not kept in the ledger (#91).
- `snapshot`, `read`, `grep`, target queries and `upload` see open shadow roots, including text and labels that come through slots (#71).
- `snapshot` and `read` include the visible child frames (at least 40x40) of any page, not only of an empty one. Text of a frame follows a `[frame N: address]` line; hidden and 0x0 frames are still left out. A frame that does not answer within a second is named in `note` (#71).
- Hidden file inputs that share one upload box have names of their own, e.g. `(upload: Cover; 2 of 2: replace)`. An upload by query goes to the input whose `accept` suits the files and fails with `AMBIGUOUS_TARGET` only on a tie (#71).

- `geo` accepts every ISO 3166-1 alpha-2 country code, with that country's main time zone and languages; it used to stop the start for all but twelve. An exit in any country now gets that country's languages instead of `en-US`. Codes that are no country (`ZZ`, `XK`) are still refused (#80).
- `profiles` no longer reports `egress.mismatch: true` for one dual-stack line whose two checks answered over IPv6 and IPv4 in the same country. `egress.dualStack` says that this happened (#80).
- A Persona has its own `navigator.geolocation` position near its exit city, on every engine, instead of this machine's (#80).
- `profiles --configure` (MCP `configure`, `PATCH /api/profiles/NAME`) also sets `engine`, `persona` and `languages`, without a restart (#79).
- New profile setting `languages` (and `browser.languages`): `navigator.languages` and `Accept-Language` of your choice, while the time zone still follows the exit (#79).
- Edits of `profiles` in the settings file apply without a restart, and `--configure` no longer writes over them. A profile with open tabs changes once they are closed; `profiles` shows what waits (#79).
- `profiles` shows the time zone a stopped profile will start with, not the one stored before its settings changed (#79).
- When the managed pool moves an anonymous profile to a node elsewhere, the profile starts again with the new exit's time zone and languages at its next idle moment or navigation, its tabs kept. A signed-in profile keeps its session; `profiles` reports the drift, now also of a time zone inside one country, with what to do in `driftAction` (#60).
- `geo: "auto"` behind a pool node whose exit cannot be measured uses the node's region. It never did, because the node's internal id was read instead (#60).
- External Chrome, Edge and Chromium behind a proxy get `--force-webrtc-ip-handling-policy` too and look up no site name on this machine. Firefox and Camoufox keep WebRTC when direct (#60).
- `profiles` reports which resolver looks up names for a running profile behind a proxy (`egress.dns`). `network.checkDns: false` turns this off (#60).
- `network.resolvers` accepts `tcp://` and `udp://` resolvers given by name, with `bootstrap` addresses that look the name up (#81).
- A resolver that stopped answering is left out also when it is a TCP, DNS-over-TLS or DNS-over-HTTPS one, or when the list mixes transports; before, only lists of UDP resolvers were checked (#81).
- When nodes fail whose hosts the subscription resolves through a resolver of its own, `profiles` gives the exact `network.resolvers` entry to approve (`pool.resolvers.suggested`). Waymark still never applies a subscription's DNS settings (#81).
- A misspelled or misplaced key in a configuration or settings file is named at startup, with its file, its path and the likely place; so is a setting in a file that cannot set it. Before, it was ignored without a word. `waymark doctor` fails on it, `waymark profiles` shows it, and `WAYMARK_STRICT_CONFIG=1` refuses to start (#138).
- On Windows, Waymark says when sign-ins in Chrome, Edge or Chromium will be lost because Windows cannot encrypt cookies in the session it runs in: in `profiles`, on the profile card, in a sign-in request to the person, and as a failed check in `waymark doctor` (#143).

Verified installs (#115)
- `waymark setup` installs a downloaded release only when `SHA256SUMS.txt`, `build-manifest.json`, the archive and the version inside it agree. It no longer installs `main` when the release tag is missing.
- Branches, commits and releases without checksums (up to v0.29.0) need `--ref REF --allow-unverified`.
- A source older than the installed app is refused unless `--allow-downgrade` is given. `rollout_windows.py stage` and `upgrade_windows.py` follow the same rule.
- `release_archive.py --release DIR` writes the archive, manifest and checksums, and `--check DIR` verifies them. Releases publish these files with a build-provenance attestation.

Memory pressure (#100)
- When memory runs short, Waymark parks idle agent tabs (85 % in use) and then closes the browsers of the longest unused profiles (93 %), external desktop browsers and shard profiles included. New `browser.hygiene` settings: `memorySoftRatio`, `memoryHardRatio`, `maxBrowserMemoryMb`, `idleProfileParkMs`, `pinnedProfiles` (docs/memory.md).
- Running calls, working tasks, requests for a person, challenges, tabs a person used and unsaved input are never parked.
- `GET /api/health` reports `memory` with each profile's `memoryMb`, and `memoryMb` per shard.
- A parked profile gets its cookies back when it opens again, session cookies included.
- Parking a profile on request is now refused when a page holds unsaved input, is on screen or belongs to another working task. The HTTP route accepts `{"force": true}`.

Secret store (#113)
- Proxy logins, pool subscriptions and nodes, session-cookie snapshots and saved sign-ins are sealed with one key that the operating system keeps (docs/secret-store.md). Existing files are sealed at the first start and the plain copies removed.
- `waymark secrets` shows how secrets are protected, `waymark secrets --rotate` changes the key. A change that is interrupted is finished at the next start.
- Waymark refuses to start (`SECRET_STORE_UNAVAILABLE`) when sealed files exist and their key cannot be read. Nothing is overwritten.
- The managed proxy core receives its nodes over its loopback API; its configuration file no longer contains them.
- Changing a profile no longer writes its proxy password back into the settings file.

Upgrade notes
- A computer without a key store keeps no session cookies and no pool nodes across restarts. On Linux install `libsecret-tools`, or set `WAYMARK_KEY_BACKEND=file` on a server without a keyring.
- Versions up to 0.29 cannot read sealed files. To go back, restore the backup made before the upgrade.

- Idle behaviour never touches a page that drives a live system. Web terminals, bastion hosts and remote desktops are recognised by their structure (a terminal surface in any frame, or a WebSocket used both ways), not by address, and get no idle click, scroll, visit or pointer move (#162).
- Idle behaviour ends with its agent: at once when the task that owns the tab ends, and after `browser.ambientMouse.agentInactiveMinutes` (default 5) without an agent call on the tab. Before, it could run on an abandoned tab for days (#162).
- Protected sites and that time limit can be changed in the console and through `/api/settings`. Turning idle behaviour off now also reaches engine shards (#162).
- Page dialogs (`alert`, `confirm`, `prompt` and the question before leaving a page) no longer open native message boxes in the desktop app, where they piled up as dead windows. One broker answers them on every engine: at once on agent and background tabs, and with a prompt inside the window for a person at their own tab (#161).
- `act`, `evaluate`, `snapshot` and `read` results list the dialogs a page opened since the last result in `dialogs`, and the ledger has a `page.dialog` entry for each. Text typed into a `prompt` is not recorded (#161).
- An agent's navigation is no longer aborted by a page that asks before it is left. On a person's own tab they are asked, and an agent call gets `HUMAN_TAKEOVER` meanwhile (#161).

## v0.29.0 - Upgrade in place: the data stays, the release changes

- `scripts/upgrade_windows.py --port N --to RELEASE` upgrades one running Windows instance on the same port with the same data. Without `--apply` it only shows the plan. It starts the new release once on a spare port with empty data, so a release that cannot start never interrupts the old one; then it closes the instance, makes a backup, switches, and compares schedules, profiles and stored identities. If anything is missing, the data goes back and the old release starts again (#131).
- Instance data lives in `~/.waymark/instances/<port>/`, outside releases. The first upgrade moves it there. `launch.cmd` in that folder always starts the current release: point shortcuts and scheduled tasks at it instead of at a release folder.
- The schedule store is found by an id kept next to the profile (`waymark-instance.json`), not by the folder's path. Moving or renaming the data folder no longer empties the schedule list.
- `GET /api/restart` lists what a restart would interrupt: busy tabs, pending human help, challenges waiting for a person, running schedules and unsaved input. `POST /api/restart/quit` closes Waymark as closing its window does and refuses while any of these exist. Both accept local programs only, not web pages.
- A stale data lock that cannot be deleted is reported with its path and error code instead of as a running instance (#132).

Upgrade notes
- Releases before 0.29 have no quit call. For a server instance the script waits 35 s before ending it, because Chromium writes cookies with a delay.
- A profile keeps its engine: existing Electron profiles stay on Electron, new ones use Chrome.

## v0.28.1 - Profiles made before the same-OS rule open again

- Since v0.27.0 a profile whose stored persona named another OS, or more than 8 GB of memory, was refused at launch with `CROSS_OS_DISALLOWED` or `INVALID_DEVICE_MEMORY`. Such personas were made by earlier releases. They now keep the device their sites already know: memory is reported as 8, as Chrome does, and a persona of another OS is marked `allowCrossOs`. `profiles` shows `crossOsWarning` for it, and `profiles --retire` replaces it with a same-OS one. New personas follow the strict rule as before.
- `allowCrossOs: true` in a profile's settings now also applies to its stored persona, as the error message says.

## v0.28.0 - Right account, right element: safe workflow plugins, schedules per profile, exact targets

Accounts and automation (#82, #124)
- Schedules and cohort pools can run in a chosen profile, with its sign-in, proxy and engine. A profile that no longer exists fails the run instead of falling back to the default account (#82).
- Listing, inspecting or validating workflow plugins no longer runs their code. Discovery reads JSON manifests only; a code module is named in its manifest and runs after the user adds its SHA-256 to `ecosystem.trustedModules` (#124).
- The read track allows navigation, reading, scrolling and hovering only. Clicks always need the write track; button labels are no longer used to guess (#124).
- Workflow steps act in the run's own tab of their profile and fail if it belongs to another account. Tripped breakers and hourly write caps survive a restart; a person clears a stopped profile in Settings (#124).

Actions (#72, #73)
- A text query resolves to the innermost element that carries the text, or to its control. Wrappers no longer cause `AMBIGUOUS_TARGET`; separate siblings still do.
- `scroll` honours `dx`/`dy` in pixels and scrolls inside a `ref` or query. `click` and `hover` accept `offset` (alias `position`) and `at`; the safety gate checks the element at that point again right before the click.
- `speed: "instant"` fills skip fixed waits, and only actions that can open a file picker wait for one.
- Pasted text is inserted exactly once in inputs, rich-text editors and open shadow roots, with both clipboard providers (#73).

Navigation and challenges (#84, #85)
- An address that answers with a download returns `outcome: "download"` with the saved file, keeps the tab usable and no longer counts as a network failure. Batch, schedule and workflow steps that follow it are not run on the old page.
- Controls in nested cross-origin frames are found reliably, so sliders inside challenge frames are no longer reported as `interactive`.

Upgrade notes
- `act`, `batch` steps and new saved scripts refuse unknown arguments with `USAGE`. They were silently ignored before. Scripts saved earlier keep running and list the ignored fields.
- `.mjs` workflow plugins need a JSON manifest with `"module"` and a trusted hash (docs/plugins.md).

## v0.27.0 - Default real Chrome desktop engine, multi-profile UI, authenticated proxy bridge & live fingerprint probe

Default real Chrome & desktop multi-profile UX (#90, #92)
- Desktop mode now defaults new profiles to `auto` (preferring real Google Chrome, then Edge, then Electron fallback) while keeping Waymark local UI (`/home`, `/audit`, `/agents`, `/insights`, `/copilot`) natively rendered in `uiSession()` with zero cold Chrome launch on startup and zero `personaApplier` deadlock (#90).
- Existing Electron profiles with real user browsing data stay pinned to `electron` via atomic `engine-mode.json` locking (immune to shell cache self-pollution) and offer an explicit `POST /api/profiles/:name/migrate-engine` preview + cookie migration workflow; desktop and server external Chrome paths keep human-like keyboard/pointer/pacing/ambient-mouse defaults active, route cookies/auth per effective engine, proxy `/copilot` mirror omnibox/history controls, and claim cross-engine OAuth popups via `page.opener()` (#90).
- Added desktop multi-profile UI: top-bar `+` dropdown / right-click / long-press profile picker (with engine badges and `overlay(true)`), context-menu "Open in another profile", interactive Settings profile create/edit/open/migrate/delete controls (`DELETE /api/profiles/:name`, `POST /api/profiles/:name/open-tab`), responsive phone & desktop layouts, and dynamic active settings file display replacing the stale `config/local.json` hint (#92).

Authenticated loopback proxy bridge & protected login fixes (#96, #59)
- Added single-event-loop `ProxyBridgePool` (`ProxyBridge.ts`, `socks5Client.ts`) supporting HTTP/HTTPS Basic auth, RFC 1928/1929 SOCKS5 auth (`0x02`-only when credentialed, `ATYP=0x03` remote DNS), PAC rule routing, fail-closed `407`/`502` with zero direct fallback, and credential-free browser launch flags for Chromium and Gecko engines (#96).
- Fixed all three `#59-A` blocking protected-login defects: removed the `app.isPackaged` block via early `--wm-login-panel` dispatch in `electron-main.ts`, enabled proxied external Chrome/Edge protected login over isolated `CONNECT` + TLS tunnels honoring context cookies, and supported HTTPS query-string login URLs/actions/landings while rejecting credential leakage in URLs (#59).

Same-OS lie-free personas & live browser fingerprint probe (#97, #98)
- `persona: "auto"` now samples strictly same-OS templates (Windows/macOS/Linux, filtering Win10 templates on Win11 hosts) without replacement across `profilesRoot`, constrains `deviceMemory` to real Chrome buckets (`<= 8`), removes all `__wm*` properties from `window` and built-ins, disables Canvas/Audio/ClientRects JS noise by default on same-OS Chrome/Edge, and validates persona coherence before launch (#97).
- Added offline loopback dual-port live browser probe (`GET /api/doctor/fingerprint`, `waymark doctor fingerprint [--profile] [--json]`, plus detected engine listing in `waymark doctor`) reporting explicit `pass` / `fail` / `not_verified` checks without vacuous passes, and honestly labelled `FpAgentHarness` as `offline-config-consistency` without synthetic scores (#98).

## v0.26.0 - Stealth OOPIF synthesis, crash-healing engine leases, draft preservation and detached Windows rollouts

Engines, stealth and recovery (#63, #76, #77)
- Out-of-process cross-origin `iframe` targets synthesize their default and Playwright utility execution contexts directly from their session root document without forwarding `Runtime.enable`, closing the cross-origin frame CDP leak and decoupling frame synthesis from head-of-line session blocking (#63).
- `EngineLeases` evicts poisoned external browser instances on `Target crashed` / closed target faults, reclaims idle external browsers and retries cleanly once; `auto` engine selection falls back from a crashing system Chrome to Edge, `ResourceReconciler` reaps wedged `url=""` external targets in both desktop and server modes, and `parkProfile` routes across shards (#76).
- Desktop and server CDP recovery honors remaining deadline budgets without leaking orphaned `Browser` connections or closing the active proxy before reattach succeeds, isolating individual hung renderers instead of entering permanent `BROWSER_DEGRADED` loops (#77).

Task lifecycle, desktop bounds and human handoff (#50, #58, #75, #78, #93)
- Stateless HTTP `/mcp` disconnects no longer trigger `tidyOnFinish` tab teardown, cross-task tab operations renew the owning task's activity timestamp, `tidyOnIdle` defaults to `false` (configurable with `idleEndMinutes` in Settings), and `tidyTask` preserves tabs with dirty inputs, rich-text drafts, selected files or active user focus while recording explicit `CloseReason.cause` values (#75, #93).
- Hidden desktop `WebContentsView` tabs apply `setBounds` unconditionally after `setVisible(true)`, `renderer.js` keys `pageInsets` updates by active tab ID so switching across AI tabs with banners never clips the bottom 74px, and restoring the window immediately releases fitted CDP viewport overrides (#93).
- `HumanHelp` enforces one open help lock per tab without downgrading signed `hostLogin` handoffs, accepts cross-turn `await_human_help` and `cancel` (`waymark help-request --cancel`), lets owning agents close their own locked tabs, and clears `accountChecks` on tab close (#58, #78).
- Challenge surface visibility walks across `ShadowRoot` hosts so hidden shadow-wrapped frames never trigger false handoffs (#50).

MCP transport, async traces and Windows rollouts (#70, #83, #86, #88)
- Concurrent `POST /mcp` calls sharing an `mcp-session-id` multiplex colliding JSON-RPC IDs without cross-wiring responses; tool calls enforce declarative server-side `TIMEOUT` deadlines, `summarizeArgs` formats null-origin and `data:` URLs cleanly, oversized `evaluate` payloads throw structured `RESULT_TOO_LARGE`, and `grep` hints `regex: true` when literal searches miss regex metacharacters (#86).
- `TraceExporter` streams ledger segments and snapshot files asynchronously with bounded LRU caching, skips snapshot disk reads during `summary()`, and writes output via `atomicWriteFile` (#83).
- `release_archive.py` builds byte-deterministic `.zip` archives across OSes with an embedded pure-Python `.whl`, `win_shim.py` heals Windows 11 Smart App Control (`WinError 4551`) blocks via `waymark.cmd`, and `rollout_windows.py` launches server/desktop releases detached from OpenSSH Job Objects (escaping Session 0 for desktop launches) while anchoring `launched.json` to verified `/health` listener PIDs (#70, #88).

## v0.25.0 - Safety gate, scheduled workflows and taskbar relaunch

Safety (#68)
- Agent actions pass one safety policy slot (`policy.safety`) in four modes: guard (default; blocks only clearly dangerous actions), review (asks the person in a desktop confirmation bar), dry-run and off. Change it in Settings → While your AI works.
- The gate checks every field in a fill and follows keyboard focus through open shadow roots and iframes. The target frame's origin controls site exemptions and appears in the confirmation bar. Navigation, uploads and cookie transfers use the same gate. Cookie imports and exports are assessed per domain, including companion sign-in domains.
- Drift checks compare the same accessible name the snapshot used, so labelled selects, comboboxes and switches fill normally in guard mode.
- In dry-run, uploads, cookie imports and exports, and page scripts return a preview and do not run. Browsing still works.
- Restricted destinations (`javascript:`, `data:text/html`, `file:`, `chrome:`, `about:config` and similar) are denied for agents. Local HTML previews opened with `windows` and `allowLocalFile:true` still work.
- Agents cannot open or change Waymark's own pages (console, settings, schedules) under any loopback address, and those pages refuse to be embedded in another page.
- Shell commands are blocked only when typed into a terminal. In issue comments, documents and chats they are data; review mode asks first.
- A confirmation always ends: the main process owns the deadline, and a closed or crashed confirmation window ends its request at once. A queued request no longer restarts the countdown.
- Target drift checks before and after confirmation, a progress-aware loop guard, a non-destructive guide overlay and a double-Esc stop for the current action. Engine shards receive safety changes, loop resets and confirmations from the control plane. Waiting for confirmation pauses only that call's timeout. Expired calls cannot open new confirmations.
- Waymark's own validated flows (schedules, challenge solving) are not rewritten into dry runs, held for confirmation or stopped as loops.

Scheduled workflows
- Schedule fixed intervals in hours or days, preserving UTC phase across restarts. Record missed slots, collection time and storage time separately.
- Capture explicit structured counters on games, software and creative works. Keep missing, ambiguous and reset counters distinct from zero.
- Preview or register aligned groups in one transaction. Pin a rule before sampling and compare chosen objects with the remaining eligible objects one interval later. See [cohort guide](docs/scheduled-workflows.md).
- Schedule daily or weekly reads by time zone in the cockpit or CLI. Runs persist across restarts and share browser tasks, ownership and audit.
- Compare bounded video metadata and document features. Optional local analysis uses only reviewed observations as future references. See [workflow guide](docs/scheduled-workflows.md).
- Recheck failed managed-node DNS routes within the configured resolver set. Do not change OS DNS. See [resolver scope](docs/adaptive-node-dns.md).
- Hold external browser capacity until exit, including during concurrent reopen and failed close (#61, #62).
- One run per schedule at a time. A freed worker starts the next due schedule immediately, so aligned groups start within their window. A stopped or timed-out run closes its tab before the slot is reused.

Network and engines
- With `geo: "auto"`, a pool node's measured exit decides time zone and country. The node name is used only when no unambiguous measurement exists (#60).
- External engines recover the page's default script context when the document was not ready at commit, so `evaluate` and `read` no longer wait out their timeout after such a navigation (#63).
- `profiles` changes and `read` with an address count as writes: a stopped or held task cannot make them.

Windows
- A Waymark icon pinned to the taskbar relaunches Waymark instead of a blank Electron page (#57).

## v0.22.0 - Browser lifecycle, protected sign-in and rolling admissions

- Server browsers start on demand. Listing profiles no longer starts an idle browser. Park a named external profile and restore its tabs on demand (#47, #61, #62).
- Protected desktop sign-in and signed host handback are available for compatible forms and clients. Passive frames no longer request a handoff (#50, #58, #59).
- DOM reads have a timeout. Out-of-process frames use native Chromium context events. Desktop reconnects preserve tab IDs and local HTML preview requires explicit opt-in (#63, #65).
- Oversized script results now return RESULT_TOO_LARGE instead of broken JSON. Use --max-chars for larger values. Downloads scope the referrer per hop; readable navigation waits for streamed HTML (#64).
- CLI, SDK and named MCP bridges honor existing session bindings. Use waymark rollout --json to inspect routing. Direct endpoints do not move. Archives include the Python build files (#49, #66).
- External Chromium profiles with proxies request the desktop WebRTC policy. This does not verify the DNS route (#60).

## v0.21.0 — Managed proxy diagnostics and profile consistency

- Managed pools can use explicit, feed-scoped node DNS mappings. Unapproved provider DNS stays out of the runtime configuration. Conflicts and uncovered hosts are reported by count (#51).
- Configure verified offline archives or alternate download sources. Launch diagnostics distinguish transport, integrity, OS policy and readiness failures. An operator-approved executable still has to pass its configured digest and local OS policy (#52, #56).
- Profile reports distinguish explicit geo selection from observed route agreement. The settings report identifies profile overrides and the actual write destination (#53, #55).
- Typed reads recognize canonical community casing and keep different communities and post IDs distinct (#54).
- CLI diagnostics compare the intended MCP endpoint with the active instance. Existing installations with a rollout ledger retain pinned CLI sessions. Active MCP connections stay on their original listeners (#49). PowerShell examples cover file and stdin evaluation.

## v0.19.2 — Read-Only Cookieless Egress Probes, Engine-Scoped PersonaApplier & Pre-Session Identity Lock (#40, #41)

Closes #40, closes #41.

- **Read-only cookieless egress probes & engine-scoped `PersonaApplier` (`#40`, `src/app/netFetch.ts`, `src/app/sessionProxy.ts`):** routed cookieless requests (`init.credentials !== 'include'`, including read-only `profiles` geo probes) directly through the ephemeral anonymous session instead of materializing persistent Electron sessions, and skipped Electron `PersonaApplier` on profiles bound exclusively to external engines so `identity.versionJump` never reports spurious cross-engine mismatches (`158` vs `156`) and `profiles` stays strictly read-only on disk even with `network.checkEgress: true`.
- **Pre-session Electron `prepareIdentityMode` before Chromium creates `Cookies` (`#41`, `src/app/sessionProxy.ts`, `src/app/electron-main.ts`):** decided `persona-mode.json` before `session.fromPath(...)` and `app.whenReady()` initialize Chromium's empty `Cookies` SQLite schema, preventing fresh Electron profiles from being misclassified as `legacy-identity`.

## v0.19.1 — Python Client Transport Resilience Against TCP Loopback Self-Connect (#39)

Closes #39.

- **Python CLI transport resilience (`#39`, `cli/src/waymark_browser/client.py`, `cli/tests/test_client_timeout.py`):** catch `http.client.HTTPException` (including `BadStatusLine` when Windows TCP simultaneous-open loopback self-connect echoes the outgoing `GET /health HTTP/1.1` request back into `HTTPResponse._read_status()`, or when probing a non-HTTP port) inside `Client._request()` so `Client.health()` cleanly returns `False` and `Client.call()` raises `NotRunningError` instead of crashing with an unhandled exception.

## v0.19.0 — First-Principles DOM Challenge Parsing, Swallowed-Escape AST Gate, Hermetic CLI Tests & Desktop Recovery

Closes #23, #24, #25, #26, #27, #28, #29, #30, #31, #32, #33, #34, #35, #36, #38.

- **Pure-JS DOM challenge detection & AST escape gate (#30, `src/challenge/widgetDetectDom.js`, `scripts/check-arch-gates.mjs`):** moved browser DOM widget detection out of template literals (where `\s` silently evaluated to `'s'` and broke DOM-text `click_sequence` CAPTCHAs) and away from bundler `__name` helper injection into a vanilla browser `.js` asset copied into `dist/challenge/`, handled button-stripped prompt text + native icon confirm controls, and added the repo-wide `no-swallowed-string-escape` TypeScript/JS AST gate plus a clean-VM sandbox verification test.
- **Global `WAYMARK_HOME` sandboxing for CLI test runners (#38, `cli/tests/_hermetic.py`, `cli/tests/conftest.py`, `cli/tests/__init__.py`):** isolated `WAYMARK_HOME` automatically across `pytest`, `unittest discover`, and direct test execution so `SetupArchiveTests` and `app.setup` never overwrite the host user's `~/.waymark/install.json`.
- **Desktop & profile recovery (#23–#29, #31–#36 via PR #37):** early startup HTTP/health listener (`startupListener.ts`), external-engine workspace restore and owned process cleanup (`ownedProcess.ts`), stale `DevToolsActivePort` `/json/version` liveness check, full `TabEvictor` guardrails and lease re-checks, live single-profile `proxy`/`geo` hot-reconfiguration (`ProfileUpdate.ts`) across CLI/MCP/HTTP, `identity.versionJump` reporting, local `isLocal: true` zero-copy CDP file uploads past 50 MiB with `2 GiB` default cap, `desktopEnv` `ELECTRON_RUN_AS_NODE` isolation, restored MCP `capabilities` tool, and Windows `zh-CN`/portability test fixes.

## v0.18.0 — Many Agents, One Responsive Window: Per-Tab Input Lanes, Paced Shell, Navigation Gate, Async Audit, Sleep-Safe Lifecycle, Adaptive UI

Closes #16, #17, #18, #19, #20, #21, #22. Follow-ups: #33, #34, #35.

Measured with `benchmarks/concurrency/bench.mjs` (30 agents, each with its own tab and MCP session, 150 MB audit ledger, i5-14400F, Windows 11, 3 runs per side):

| | v0.17.0 | v0.18.0 |
|---|---|---|
| main-process lag p99 / max | 525 / 2322 ms | 5.8 / 35 ms |
| main process stopped > 120 ms, per minute | 45 times, 27 s | 0 |
| mouse press on a tab to page visible, p90 / max | 72 ms / over 10 s | 10 / 27 ms |
| `/api/summary` p50 | 2352 ms | 3.1 ms |
| agent steps per minute (20 reading, 10 clicking) | 115 | 2617 |
| all 30 clicking and filling: steps per minute, click p50, fill p50 | 37, 13.9 s, 34.4 s | 848, 4.5 s, 5.4 s |
| failed agent calls per run | 1–10 | 0 |

- **The window stays free while dozens of tabs report (#21, `src/app/shell/pace.js`):** reports from tabs (loading, title, step, task) are drawn together at most every 100 ms and at most a fifth of the time, never under a pressed mouse button and not when nothing changed; a tab switch is drawn at once. On v0.17 the shell renderer was 98–100% busy with 30 working tabs and stopped reading the main process's answers, so the strip, panel and menus froze for up to minutes.
- **Background agent tabs never take the user's tab or keyboard (#21):** agent tabs open in the background with a real size (one same-tick show/hide), `focusOnNavigation: false`, and no `bringToFront` for shell tabs; the runtime's active tab follows the window.
- **One input lane per desktop tab (`InputLanes`):** shell tabs take CDP input on their own target, so 30 agents click and type at once; external engines, server pages and the clipboard (including Ctrl+C/X/V) share one lane. Popups are attributed to the agent that opened them, an act re-checks takeover and cancellation after its wait, and mouse moves and drags in hidden tabs no longer wait for the next paint.
- **Navigation gate (#19):** fair per-profile admission for tab opens and reused-tab navigations (`hygiene.maxConcurrentNavigations` 8, `maxQueuedNavigations` 128, `navQueueTimeoutMs`), held only while loading, re-entrant, cancelled when the caller leaves; typed `ENGINE_BUSY` with `retryAfter`. `maxInFlightOpens` defaults to 0 (off) so opens queue instead of failing before the gate.
- **Commit-first navigation (#17):** `goto` waits for commit, then `domcontentloaded` or `readyWhen` within `browser.navReadinessMs` (default 8000); a stalled sub-resource returns `outcome: "partial"` with `readyState` and `slowResources` instead of `NAVIGATION_FAILED`, for new tabs, `navigate`, `read({url})`, back, forward and reload.
- **Audit ledger (#18):** one buffered async writer per ledger, size-rotated immutable segments, tail-seek startup on large ledgers, reads that see queued lines, async screenshots and snapshots; history is kept (`audit.retentionDays` owns it), `audit.mode: full | compact | off`.
- **Sleep, wake and network change (#16):** lifecycle state machine (`starting → running → suspended → resuming → running | degraded`), `BROWSER_RESUMING`, `/healthz` and `/readyz` (broken egresses report `degraded` with 200); time asleep does not count as task idleness or session age, so waking no longer closes agents' tabs; network adapters are checked every 15 s off the hot path.
- **Hot paths off the main thread (#21):** workspace saves debounced (500 ms, async atomic write), task history indexed in memory, `savedTokens` and client config checks cached.
- **Tab cap, idle TTL and `reuseTab` (#20):** `hygiene.maxTabsPerProfile` and `hygiene.idleAgentTabTtlMs` park tabs without losing their page id (off by default; see #34), `reuseTab` on `navigate`/`read`, non-fatal `openHome`.
- **Adaptive UI (#22):** declarative presets `simple`, `standard`, `pro` and per-module toggles from one registry (`src/core/uiConfig.ts`), live through `/api/ui-config` and the MCP tool `ui_config`; agents may change layout and modules but not focus policy or usage recording. Local usage counters (no URLs, titles or text) produce suggestions.
- **Tests and benchmark:** `test:background`, `test:lanes`, `shell_pace`, `input_lanes`, `v018_concurrency_and_ui`; `benchmarks/concurrency/bench.mjs` measures lag, tab-switch time, `/api/summary`, memory and where every click and fill landed.

## v0.17.0 — One Identity Per Profile on Every Engine: Persona in Electron Tabs, Engine-Bound Chrome Version, Egress-Aligned Geo, Read-Only Listing

Closes #15.

- **One decision, every engine (`src/browser/persona/IdentityResolver.ts`):** a profile presents either its Persona or the host. New settings `persona: "auto" | "on" | "off"` and `geo: "auto" | "host" | "domestic" | "international" | "<country code>"` per profile (and `browser.persona` / `browser.geo` for `default`). `auto` is decided once and kept in `persona-mode.json` (`{mode, decidedAt, reason, version}`): a new profile gets its Persona (`fresh-profile`); an Electron session folder that already holds browsing data keeps the host identity (`legacy-identity`), and a profile that browsed on chrome, edge, chromium, camoufox or firefox keeps the Persona those engines already showed (`legacy-persona`; a profile used on both follows the engine it is set to), so accounts signed in before 0.17 keep the device they know. `on`/`off` replace the decision; `profiles --retire` sets the profile to its new Persona (`retired`). The Electron applier, the chrome/edge proxy and the camoufox/firefox launch all take the result from the resolver.
- **Persona in the desktop app's own tabs (`src/app/personaApplier.ts`):** each profile session gets the Persona user agent and `Accept-Language`; each tab gets, over `webContents.debugger` and before its first document, `Emulation.setUserAgentOverride` with UA-CH metadata, time zone, locale, CPU cores, `devicePixelRatio` and screen, and the init script, with auto-attach so cross-site iframes, workers and `window.open` popups are covered before they run. `Sec-CH-UA`, `Sec-CH-UA-Mobile` and `Sec-CH-UA-Platform` are sent on secure requests. Host mode presents the machine as Google Chrome of the same version, with `Electron` and `waymark-browser` removed from the user agent (moved here from the in-process CDP proxy). Waymark's own windows use the `persist:waymark-ui` session.
- **Chrome version bound to the engine:** the Persona's user agent, brands and full version list follow the engine that renders it: `process.versions.chrome` in Electron, the version Chrome or Edge reports at launch. GREASE brands are generated with Chrome's seeded algorithm (`src/browser/persona/engineUa.ts`).
- **chrome/edge and camoufox/firefox:** the proxy applies `setDeviceMetricsOverride` (DPR and screen) on pages, the Persona in iframes, and the UA plus init script in dedicated, shared and service workers before they run. Gecko engines in host mode keep their own user agent, locale and time zone.
- **`devicePixelRatio` and `matchMedia` on the window instance:** `Window` is a `[Global]` interface, so its attributes and operations live on the window object. The init script now defines `devicePixelRatio` and wraps `matchMedia` there (resolution and device-pixel-ratio queries answer for the Persona's DPR), keeping the native setter.
- **Geo from the egress the profile actually uses (`src/browser/network/egressGeo.ts`):** at session start, through the profile's own network path, the domestic side (ipip.net) and the international side (ipinfo.io, then ipapi.co) are read in at most 4 seconds; the Persona takes that country and the echo's IANA time zone, stores it, and keeps it for the whole run. When the two sides leave from different countries, `auto` does not align: the profile keeps the host geo and reports `geoAlignment: "ambiguous-split-egress"`. `PersonaGeo.source` gains `host`.
- **Read-only listing with what was applied (`src/browser/network/ProfileReport.ts`):** `profiles` writes neither `persona.json` nor `persona-mode.json`. Each profile reports `identity {mode, reason, engine, applied, lastAppliedAt, engineChrome}` from an in-memory ledger the appliers write (`applied: false, reason: "not-launched"` before its first tab), and `geoAlignment` (`aligned`, `explicit`, `host`, `drift`, `ambiguous-split-egress`, `unverified`). A drift is recorded once as `persona.geo_drift`; each application as `persona.applied`. `waymark profiles` prints both.
- **Tests:** `tests/persona_identity.test.ts` (resolver, legacy rule, overrides, engine binding, GREASE, echo parsing and fallback, alignment rules, launch alignment, read-only listing, init script on the window instance) and `tests/persona_electron_e2e.ts` (`npm run test:persona`): real Electron with a fresh and a seeded profile, checking the top page, a cross-site iframe, a dedicated worker, a popup and the headers the server receives.

## v0.16.1 — Selectable Human Typing Speed Tiers, Pluggable Typing Cadence Model & Rich-Text Composer Stability

- **Selectable Human Typing Speed Tiers & Hybrid Long-Text Strategy (`#14`):** Added five declarative speed tiers (`slow`, `normal`, `fast`, `burst-paste`, `instant`) in `src/capabilities/providers/typingCadence.ts` + `HumanKeyboard` and registered built-in `BurstPasteKeyboard` (`action.keyboard.burst`). `fast` delivers ~120–155 WPM burst typing (~250 characters in ~6–10 s) with genuine log-normal inter-key variance, burst acceleration, and word/punctuation/newline micro-pauses; `burst-paste` splits long multi-paragraph text at natural clause/line boundaries into chunk inserts with cognitive pauses and keystroke-types the tail in ~1–2.5 s. Selectable per call (`act` / `batch` `{ speed, typing }`, CLI `waymark type|fill --speed`), per site (`browser.typing.siteRules`), per profile (`profiles.<name>.typing`), or globally (`browser.typing` / `/api/settings`).
- **Pluggable Custom Typing Cadence Model (`#14`):** Extended `capabilities.plugins` (`src/capabilities/plugins.ts`) with `PluginKeyboard` and external JSONL `kind: "keyboard"` process providers (`processKeyboard`) returning custom `TypingStep[]` plans or cadence overrides, with automatic fallback to `HumanKeyboard` on failure.
- **Rich-Text / `contenteditable` (DraftJS / Lexical / ProseMirror) Prefix-Loss Governance (`#14`):** Added zero-DOM-mutation `prepareEditableSession` (`src/browser/actions/editableTarget.ts`) enforcing post-click mount settle, inner editable descendant binding, caret-at-end collapse, periodic mid-stream focus/caret re-anchoring against async autosave/card-mount blurs, ARIA autocomplete popup (`aria-expanded` / `aria-activedescendant` / open `listbox`) `Shift+Enter` newline protection, rich-text synthetic typo suppression, and bounded prefix-loss reconciliation.

## v0.16.0 — Fleet Scaling Shards, Per-Egress Health Ledger & Circuit Breaker, Long-Run Resource Hygiene, Coalesced Atomic Writes, and Typed `read` Outcomes + `SessionCadence`

- **Protocol-Typed Navigation Failures, Per-Egress Health Ledger & Half-Open Circuit Breaker (`#9`):** Added `src/browser/network/{navError,EgressHealthLedger,egressNavigation,egressProbe}.ts` to classify Chromium `net::ERR_*`, Gecko `NS_ERROR_*`, and HTTP response codes purely from protocol signals (`layer: 'proxy' | 'tls' | 'dns' | 'connect' | 'http' | 'page'`, `egressSuspect`). Tracks a sliding window per egress (site 4xx/5xx and post-commit slow pages never penalize the tunnel), fails fast (`< 50 ms`) with `EGRESS_DEGRADED { retryAfter }` while tripped, auto-closes via half-open proxy/session probes, enforces anonymous-only `rotateEgressOnDegraded`, and exposes health via `profiles { action: "health" }`, `GET /api/profiles/health`, and `waymark profiles --health`.
- **Control-Plane / Data-Plane Multi-Engine Sharding & Per-`userData` Lock (`#10`):** Separated the single `/mcp` + HTTP + `TaskStore` + `AuditLog` control plane from `N` forked data-plane engine shards (`src/browser/shard/*`, declarative `engine.shards: 'auto' | n` and `engine.maxPagesPerShard`) with disjoint sticky least-loaded profile placement, on-demand default profile boot, globally unique sequential `pageId` allocation, and isolated crash/respawn recovery restoring affected profiles as lazy tabs while unaffected shards continue serving. Added `src/core/userDataLock.ts` (`O_CREAT | O_EXCL` PID + start-time lock) preventing any two processes or shards from corrupting a shared `userData` directory.
- **Target-Ownership Reconciler, `/api/health` Self-Health & Staged Remediation (`#11`):** Added `src/browser/hygiene/{SelfHealthMonitor,ResourceReconciler,ProfileParking,healthReport}.ts` and `src/http/healthApi.ts`. Exposes `monitorEventLoopDelay` lag (`p50`/`p90`/`max`), CDP RTT p90, global/per-session open p90, and Electron `app.getAppMetrics()` process census directly on `GET /api/health`; enforces target-ownership invariants with `system/reconcile` audit entries across three smallest-blast-radius stages (close orphan targets -> park & recycle single leaking profile context -> restart single over-budget shard); and returns fast `ENGINE_BUSY { retryAfter }` back-pressure under overload.
- **Unified Path-Coalesced `fsync` Atomic State Writes & AST Gate (`#12`):** Added `src/core/atomicWrite.ts` (`atomicWriteFile` with per-path write coalescing, unique sibling temp names, `fsync`, and bounded exponential backoff on Windows `EPERM`/`EACCES`/`EBUSY`, plus `atomicWriteFileSync` and `atomicRenameSync`), routed all state-file writers (`TaskStore`, `WorkspaceStore`, `sessionCookies`, `AuditLog`, `skills`, `clients`, `mihomo`, `Downloads`, `DeclarativeScripts`, `PersonaCatalog`, `settingsApi`) through it, and enforced `scripts/check-arch-gates.mjs` in `npm run lint:arch` to forbid raw `fs` `rename`/`renameSync` anywhere outside `src/core/atomicWrite.ts`.
- **Typed `read` Outcome Primitive, Declarative Identity Registry & `session.cadence` Slot (`#13`):** Added declarative per-site URL identity table `src/browser/perception/identityRegistry.ts`, structural + `discriminator.content`/`discriminator.risk` 8-way outcome classifier `src/browser/perception/{readOutcome,TypedRead}.ts` (`content` | `challenge` | `unavailable` | `login_wall` | `identity_mismatch` | `media_only` | `empty` | `network`, supporting one-shot `read { url, profile }` / `waymark read --open URL` and `Client.read(...)`), and the swappable `session.cadence` capability slot (`AdaptiveSessionCadence`) with text-length dwell, pick/rest/away rhythms, and per-profile challenge-rate feedback.

## v0.15.0 — Zero-Violation Architecture, Structural OTP Classification, Cross-Tab Input Mutex, Local Browser Cookie Reuse, and Native Ecosystem Flywheel

- **Architecture & Modularity Overhaul:** Eliminated all 46 circular and cross-layer dependency violations (`npm run lint:arch` now runs with empty `.dependency-cruiser-known-violations.json` `[]`), added the `ecosystem` domain layer, and split all four legacy monoliths (`BrowserRuntime.ts`, `ChallengeBroker.ts`, `src/mcp/server.ts`, `cli.py`) cleanly below the 600-line file / 80-line function ratchet (`scripts/size-baseline.json` cleared of all 4 monolith entries).
- **Language-Agnostic Structural Challenge Classifier (`#4`):** Extracted `src/challenge/classifier.ts` to separate CAPTCHAs from OTP/2FA inputs by DOM, frame, widget, and control topology instead of localized natural-language blacklists — eliminating false `HUMAN_TAKEOVER` locks on email/SMS OTP pages across languages while preserving detection of graphic CAPTCHAs, sliders, ordered clicks, and Turnstile/interstitials.
- **Cross-Tab Physical Input Serialization (`#5`):** Added process-wide FIFO `InputMutex` (`src/browser/InputMutex.ts`) in `ActionRunner.ts` with explicit DOM focus binding so concurrent multi-tab writes (`fill`, `type`, `paste`, `click`, `select`, etc.) never interleave keystrokes or raise false `USER_TAB` locks while reads remain concurrent.
- **ARIA `combobox`/`listbox` Option Extraction & Event-Driven Bounded Settle (`#6`):** Extended `captureScript.ts` and `comboboxSelect.ts` to extract and select options across native `<select>`, editable `input[role="combobox"]`, and virtualized/scrolled ARIA `listbox` popups (tested on 151-year selectors), and replaced slow post-action waits with bounded `settleAfterAct` that ignores heartbeat attribute mutations.
- **Read-Only Local Browser Cookie Discovery & Reuse (`#8`):** Added cross-platform discovery (`chrome`, `edge`, `browseros`, `brave`, `arc`, `vivaldi`, `firefox`), Channel A live CDP/BrowserOS reading and Channel B read-only SQLite + Windows DPAPI/`node:crypto` AES-256-GCM extraction (`src/browser/cookies/*`), SSO companion domain expansion, `anon_pool` hard isolation boundary, optional lazy per-profile `autoReuse`, and `waymark cookies sources|import --from-browser`.
- **Native Plugin Ecosystem, Small-Model Capability Slots & SFT/DPO Trace Flywheel (`#7`):** Added 3 hot-swappable slots (`discriminator.content`, `discriminator.risk`, `policy.browser`) with built-in heuristics, `.mjs` adapters, and Python stdio SLM bridge templates; dual-track workflow `PluginRuntime` (`read` anonymous pool vs persistent `write` track with hourly rate caps, log-normal dwell, content gates, and automatic `CircuitBreaker`); and redacted SFT/DPO `TraceExporter` (`waymark plugin`, `waymark traces`).

## v0.14.0 — Lazy Workspace Restart Recovery, Two-Level Nested Frame Slider Classification, Event-Driven Agent Pointer

- **Lazy Tab & Workspace Restart Recovery (`WorkspaceStore`):** Waymark persists open tabs (`waymark-workspace.json`) with preserved `pageId`, `openedBy`, and profile bindings. On restart, tabs remain lightweight placeholders with zero startup network traffic until first accessed (`tab_restored` notice), while submission result pages, internal cockpit URLs, and non-HTTP documents become `restart` tombstones (`PAGE_CLOSED`) to avoid replay. Disable via `browser.restoreWorkspace: false`.
- **Two-Level Nested Frame Slider Classification & Local Solve (`#18`):** Extracted `widgetDetector.ts` and enabled recursive frame traversal + `readDeclaredControls` slider fallback so sliders drawn two levels deep inside provider iframes (e.g. outer verification frame + inner widget iframe) classify directly as `slider` and run local gap matching without misclassifying ordinary article range controls.
- **Event-Driven Low-CPU Agent Pointer (`AgentPointer.ts`):** Tracks pointer coordinates with zero timers when idle and optionally renders a CSS `translate3d` pointer overlay when `browser.showAgentPointer: true` (keeping zero DOM mutations when off).

## v0.13.0 — Incremental Perception (`since:last` / `ifNoneMatch`), Declarative Script Distillation, and Reproducible Token Ablation Benchmark

- **Session-Scoped Incremental `snapshot {since}` & Conditional `read {ifNoneMatch}`:** `SessionPerceptionCache` tracks per-(session × tab) snapshot baselines and 12-hex content hashes, returning compact line deltas or `unchanged: true` with empty body when unchanged and crediting avoided bytes into `tokensSavedDiffs`.
- **Trajectory-to-Script Distillation (`scripts`):** `DeclarativeScriptStore` saves zero-JS named micro-action sequences, distills successful audit sessions (resolving snapshot `ref` targets back into zero-DOM `find: {role, name}` queries), and replays them in one `batch` round-trip via MCP (`scripts`) and CLI (`waymark scripts`).
- **Reproducible Token Ablation Benchmark (`benchmarks/tokens/`):** Added `npm run bench:tokens` comparing naive full loops (`L0`), incremental deltas (`L1`), zero-DOM batch + expect (`L2`), and distilled declarative script replay (`L3`) on payload size, call turns, and DOM mutation count.

## v0.12.0 — Global Insights Console, Per-Profile Personas, Zero-DOM Targeting & Micro-Action Batching, Non-Chromium Engines

- **Global Insights Visualization Restored (`#/insights`):** Restored the Data Insights dashboard directly into the Waymark Console sidebar (`Insights`) and `/insights`, added a saved-tokens badge alongside saved time on the console Home view, and tracked `tokensSavedBatch`.
- **Per-Profile Self-Consistent Device Personas & 468-dim FP-Agent Benchmark (#1):** Each profile persists a coherent hardware `DevicePersona` (`persona.json`) with prototype-level + CDP overrides, exit-IP/node geo alignment, cross-field consistency validation, `retire` rotation, and a 468-dimensional (`418` static + `50` behavioral) FP-Agent benchmark suite.
- **Zero-DOM-Mutation Targeting & Micro-Action Batching (#2):** `act` and `download` now accept `{selector, text, role, name, frame, nth, find}` computed inside an isolated world with zero page DOM mutations (`MutationObserver` clean), `act` supports `expect` assertions, and the new `batch` tool runs human micro-action sequences (`scroll -> hover -> wait_jitter -> click`) with log-normal jitter.
- **Non-Chromium Engines (`camoufox` / `firefox`) & Interactive Floating Handoff Bar (#3):** Extended `ExternalEnginePool` to launch hardened Firefox/Camoufox contexts with persona alignment, and upgraded the desktop floating handoff pill with engine badges and direct `Take over` / `Done` / `Cancel` actions.



- **`tidyOnIdle`: an idle task can keep its tabs.** By default a task that goes quiet for `idleEndMinutes` is still released as before. With `tidyOnIdle: false` its tabs, its group and the session's current tab stay, and the next call from the same session resumes the same task, so scripted readers that pause like people (rests longer than 15 minutes) no longer come back to `PAGE_CLOSED` on every tab.
- **navigate to a tab that went away opens a replacement.** `navigate {"page": N, "url": ...}` on a tab this session opened that the user, a crash or the page closed opens a new tab in the same profile and says so in `note`; reads and actions on it still get `PAGE_CLOSED`, and a tab the session closed itself is never replaced.
- **The Python client's `timeout` bounds the whole call.** It applied to each socket read, so a reply that kept trickling in could hold a call for hours. A call that runs out of time raises `WaymarkError` with `code="TIMEOUT"`; `NotRunningError` is left for a Waymark that is not there.

## v0.10.0 — High-concurrency multi-agent kernel, multi-engine support, zero-DOM batching, protected sign-in & adaptive UI

### High concurrency, responsiveness & lifecycle
- **Responsive desktop shell under heavy agent load (`src/app/shell/pace.js`):** tab reports coalesce at most every 100 ms and never interrupt a pressed mouse button or active tab switch; agent tabs open in the background without stealing focus (`focusPolicy: 'preserve-user'`).
- **Per-tab input lanes (`InputLanes`):** desktop tabs accept CDP input concurrently while external engines, server pages and clipboard actions serialize cleanly; popup attribution, stale-state checks and hidden-tab mouse moves no longer block.
- **Fair navigation admission (`NavigationGate`) & commit-first readiness (`ReadinessWaiter`):** per-profile/session admission queues with bounded `ENGINE_BUSY` back-pressure; navigations wait for commit + `domcontentloaded` / `readyWhen` within `browser.navReadinessMs` and return typed `outcome: "partial"` with `slowResources` when stalled sub-resources hang.
- **Control-plane / data-plane engine sharding (`engine.shards`):** optional multi-process worker shards (`src/browser/shard/*`) with sticky profile routing, global monotonic page IDs, crash-isolated respawn and PID+start-time `userData` locks (`src/core/userDataLock.ts`).
- **Sleep/wake & network-change lifecycle (`LifecycleState`):** explicit `starting -> running -> suspended -> resuming -> running | degraded` state machine with `/healthz`, `/readyz`, `BROWSER_RESUMING`, and background reconnection.
- **On-demand server browsers, idle profile parking & tab caps:** server mode starts browsers on demand; `waymark profiles --park NAME` releases idle named profile browsers while keeping tabs for lazy reload; optional `hygiene.maxTabsPerProfile`, `hygiene.idleAgentTabTtlMs`, `reuseTab` and `/api/health` self-diagnostics (`SelfHealthMonitor`, `ResourceReconciler`).
- **Async rotating audit writer & atomic state writes:** buffered async `AuditWriter` with size-rotated segments, tail-seek startup, `audit.mode: full | compact | off`, and unified path-coalesced `fsync` writes (`src/core/atomicWrite.ts`) enforced by AST gates.

### Multi-engine, zero-DOM actions & token efficiency
- **Dynamic multi-engine routing (`ExternalEnginePool`):** run profiles or host rules in native Chrome, Edge, Chromium or Firefox alongside Electron via a zero-`Runtime.enable` CDP proxy (`StealthCdpProxy`), with `LaunchGate` bounded cold-spawn concurrency, co-pilot live mirror tabs and interactive floating handoff bar.
- **Zero-DOM targeting, `batch` & `expect`:** `act` and `download` accept `{selector, text, role, name, frame, nth, find}` resolved inside an isolated world without mutating page DOM; `batch` executes 1–25 human-jittered micro-actions in one call with post-action `expect` checks.
- **Incremental perception & declarative scripts:** session-scoped `snapshot {since: "last"}` and conditional `read {ifNoneMatch}`, plus `scripts` to save or distill audit trails into replayable zero-DOM JSON sequences (`benchmarks/tokens/`).
- **Typed `read` outcomes & `session.cadence`:** 8-way structured `read` classification (`content`, `challenge`, `unavailable`, `login_wall`, `identity_mismatch`, `media_only`, `empty`, `network`), declarative `identityRules`, and swappable `session.cadence` capability slot.
- **Selectable human typing speed tiers & rich-text stability:** five speed tiers (`slow`, `normal`, `fast`, `burst-paste`, `instant`) with per-call/site/profile overrides, external keyboard cadence plugin support, and zero-DOM-mutation rich-text / `contenteditable` focus and caret handling (`editableTarget.ts`, `pressAction.ts`).

### Security, login, cookies, challenges & ecosystem
- **Protected desktop sign-in & signed host handback (preview):** opt-in local encrypted vault (`waymark passwords`, `docs/protected-login.md`) for native Electron and direct-route Chrome/Edge/Chromium forms, plus signed host login handback (`docs/host-login.md`).
- **Read-only local browser cookie discovery & reuse:** discover and import cookies from local Chrome, Edge, Brave, Arc, Vivaldi, Firefox and BrowserOS (`waymark cookies sources|import --from-browser`), with SSO companion domain expansion and anonymous profile isolation.
- **Structural OTP/CAPTCHA classification & nested iframe sliders:** language-agnostic DOM/frame challenge classifier (`src/challenge/classifier.ts`), pure-JS DOM widget detector (`src/challenge/widgetDetectDom.js`) with two-level nested iframe slider support, and passive-frame false-handoff suppression.
- **Plugin ecosystem, small-model slots & trace export:** hot-swappable `discriminator.content`, `discriminator.risk`, and `policy.browser` slots, dual-track workflow `PluginRuntime` with circuit breaker, and redacted SFT/DPO `TraceExporter` (`waymark plugin`, `waymark traces`).
- **Adaptive multi-user UI & Insights console:** declarative `simple` / `standard` / `pro` presets and live module toggles via `/api/ui-config` and MCP `ui_config`, local zero-privacy UI habit suggestions (`UiBehavior`), and integrated `#/insights` console dashboard.
- **Desktop & CLI ergonomics:** live single-profile `profiles --configure`, 2 GiB local zero-copy CDP uploads + hidden file-input targeting, bounded DOM reads & `RESULT_TOO_LARGE` (`--max-chars`), scoped download referrers, lazy workspace restart recovery, `tidyOnIdle`, persistent Python SDK (`WaymarkClient`), `doctor --mcp-endpoint`, rollout routing and hermetic CLI tests.

## v0.9.0 — tasks, a new console, a Chrome-style tab strip, human help, and setup without GitHub

### Everything on out of the box

- **The launcher in `npm/bin/waymark-browser.mjs`** installs and starts Waymark from the source tree in one command: it creates a private Python environment in `~/.waymark/venv`, installs the CLI of the same version, sets up the app on first run (and after an upgrade) and starts it. Other CLI commands pass through (for example, `doctor`). PyPI falls back to a mirror; on Windows a missing Python is installed for the user with winget.
- **ddddocr is part of `pip install waymark-browser`.** `[ocr]` remains as an alias; `waymark setup` installs ddddocr if it is still missing and `waymark doctor` flags its absence.
- **On by default:** autonomous pointer drift while the agent thinks, a screenshot after each step in the ledger, and page scripts for `evaluate`. Pointer drift has its switch in Settings; screenshots (`audit.captureScreenshots`) and page scripts (`browser.allowPageScripts`) are turned off in `config/local.json`. A value you already saved in `data/settings.json` is kept.

### Every AI connection is a task (#25)

- **One MCP session, one task.** `initialize` always returns an `Mcp-Session-Id`; each session gets its own identity, its own tab group and its own task (name, client, sites, steps, screenshots). `name_session` no longer overwrites another session's name, `tabs list` answers `{mine, otherAgents, user, degraded}` per session, and a write to a tab owned by another task warns or is refused instead of silently succeeding. A stale session id gets HTTP 404 and the client re-initializes.
- **Tabs belong to their task.** The console and the CLI can inspect or stop a task and manage human help: `waymark tasks`, `waymark task <id>`, `waymark stop <id>` and `waymark help-request`. See Memory below for what happens to the tabs at task end.
- **Human help is one flow.** `request_human_help` / `await_human_help` (login, captcha, approval) raise a desktop notification, a bar on the page and a card on the console home; when you press **Done** the AI continues within a second. While the AI acts, a page shows a coloured border and, if enabled, your clicks and keys are held back for the length of the action; **Take over** pauses the AI on that page.
- **Cloudflare-style interstitials** ("Just a moment…", Turnstile) are recognized passively and reported as a pending challenge with a state, instead of an empty `read` (#31).

### Console: the new tab page

- Home (what your AI is doing now, what needs you, recent tasks), History (every task step by step with screenshots), Skills, Connected AI (one-click setup for Claude Code, Codex, Cursor, VS Code, Claude Desktop, WorkBuddy; existing config is backed up and never overwritten) and Settings, in one page that replaces the dashboard, the audit window and most of the side panel. Light and dark, Chinese and English. The 0.8 pages stay at `?classic=1` for this release.
- History marks a task that ends after its idle timeout as **Ended idle**, separate from **Done**.

### Tab strip

- The tab strip shows the name, colour and collapsed state your AI sets for its group. It applies only changes from the AI and never collapses the group you are currently viewing.
- Tabs shrink evenly like Chrome's down to 96 px, then the strip scrolls; the active tab is always scrolled into view, and an **all tabs** list (Ctrl+Shift+A) searches, groups by task and closes a group or the failed tabs at once.
- The close button sits at a fixed place on the right of each tab, and widths do not change while the pointer is in the strip, so closing tab after tab hits the next close button at the same spot.
- AI tabs keep their titles (even at the minimum width); the client shows as a small coloured dot, the task as a group chip and a coloured line under its tabs. Steps and the "now doing" line follow the UI language.

### New tools

- `grep` searches snapshot lines or visible text; `diff` compares a tab with its last capture. `read` reports the total length and the next offset for long results.
- `upload` selects or clears files on an input or pending picker. It only accepts files under configured upload roots and excludes sensitive files. `pdf` prints into the downloads directory without a caller-supplied path. Both work in the desktop app and Chromium server.
- `tab_groups` updates your task's group metadata and membership. `windows` lists desktop windows and opens or closes task-owned one-tab windows.
- `save_skill`, `list_skills` and `mark_skill_run` persist reusable steps and run counts. `history` filters recorded visits by text and time, scoped to your task by default. See [local file and history controls](docs/security.md).
- The tools are available through MCP and dedicated CLI commands, with audit and task-step records. New tool steps follow the console's UI language.

### Reliability

- **A lost browser is reported in seconds** (`BROWSER_DEGRADED` in about 15 s instead of hanging 5–8 minutes) and recovered in the background; no restart needed (#30).
- **A failed open leaves no `chrome-error` tab behind**, and failed tabs can be closed in one go (#32).
- **One configuration for both modes**: the desktop app and the server read the same `config/local.json` and settings, so switches turned on in one take effect in the other (#29).
- **Idle steps** skip loading documents, have their own time budgets, and record which steps started, completed, or were cut off. The ledger also says whether a visit left the page and restored it (#26).
- `npm start` says it starts the Chromium server mode and points to `npm run app` for the desktop window (#27).
- Agent identity no longer guesses "Claude Code" for unknown clients such as a Python CLI.

### Memory

- An MCP disconnect leaves the original task and tabs available for two minutes. Reconnect with the original `groupId` in `tabs list`. A connected task with no calls for 15 minutes ends as `idle`. Configure `tasks.idleEndMinutes` and `tasks.closeTabsOnEnd`; tidying closes task-owned tabs except those activated, detached, held, or awaiting human help.
- In the Windows 40-tab desktop benchmark, task cleanup reclaimed 1,936.2 MiB of private memory and the process count returned from 45 to 5. Sixty seconds after cleanup, private memory was 433.8 MiB (baseline: 442.8 MiB). The reconnect window intentionally retains the tabs until it expires.
- Closed tabs release their refs and snapshot hashes. Finished tasks release their in-memory records, group indexes and notices. The ledger keeps history and screenshots on disk. See [memory settings](docs/memory.md) and the [benchmark comparison](bench/comparison.md).

### Security

- Pin the transitive `cross-spawn` dependency to 7.1.1, which fixes three Windows command and argument injection advisories (GHSA-ghv9-86vm-4v8m, GHSA-m6qr-m48x-3xhh and GHSA-w3gc-668g-rf8f).

### Setup works without GitHub

- The PyPI package carries the app source (about 360 KB more), so `waymark setup` no longer downloads it from GitHub; `--ref` and `--archive` still work. npm and the Electron download fall back to mainland mirrors (npmmirror) when the default registry stalls or fails. A machine in mainland China without a proxy now installs end to end.

## v0.8.0 — profiles (several accounts side by side), proxy routing, drag

### Profiles: several accounts of one site at once (#24)

- **A profile is browser storage of its own**: cookies, local storage, IndexedDB, cache, service workers, site permissions and Waymark's session-cookie copy. Declare them in the settings file (`"profiles": {"xhs-a": {"label": "XHS A"}, "xhs-b": {"color": "#2f9e44", "proxy": "http://127.0.0.1:7891"}}`); `default` is the storage Waymark always had and nothing about it changes without configuration. A tab belongs to one profile for its whole life, so two accounts of one site stay signed in side by side and switching account no longer means signing out. See [docs/profiles.md](docs/profiles.md).
- **Desktop app:** one Electron session per profile (`APP/data/electron-profile/profiles/<name>` unless `userDataDir` says otherwise), opened on first use, each with the permission gate, its own session-cookie copy (restored after a restart, per profile) and its proxy. `target=_blank` links, `window.open`, and the window's "open link/image in new tab", "duplicate tab" and selection search keep the tab's profile. Tabs of a named profile carry a stripe in its colour and its label in the tab strip. **Chrome driver:** one persistent Chrome context per profile, launched on first use.
- **MCP:** `profile` on `tabs` (new, list), `navigate`, `cookies` and `auth_status`; a new `profiles` tool lists profiles, their open tabs and how each reaches the network. `navigate` with `profile` reuses the current tab only when it is in that profile and otherwise opens one there (the `note` says so); a tab given by `page` in another profile fails with `USAGE` (a tab never changes profile). `download` uses the tab's profile; `auth_status` keeps a probe per profile. The ledger marks steps taken in a named profile's tab with `profile`. **CLI:** `--profile` on `open`, `goto`, `tabs`, `cookies` and `auth`; `waymark profiles`.
- Not separated, and documented as such: the device fingerprint (user agent, language, time zone, screen, canvas, WebGL).

### Proxy routing by host or by profile (#23)

- **`proxy.rules`** send hosts to a proxy or direct, first match wins (`{"match": ["*.x.com", "*.reddit.com"], "server": "http://127.0.0.1:7890"}`), and **`proxy.default`** says where the rest go (`system`, the default, `direct` or a proxy), so mainland and intranet sites go direct and foreign ones through the local proxy in the same window. A profile's own `proxy` takes all its addresses. Loopback (Waymark's own pages) is always direct. Rules compile to a PAC script; when they fall back to the system proxy, the desktop app takes the system proxy's answer at startup. See [docs/proxy.md](docs/proxy.md).
- Everything of a tab goes the same way: page loads, the page's requests, WebSockets, `download` and `auth_status` probes. Behind a proxy WebRTC is held to the proxied path (`disable_non_proxied_udp`), so a page cannot learn the machine's own address through it.
- **Proxies with a user name** (`http://user:password@host:port`) are answered by host and port, for tabs and Waymark's own requests; a proxy that keeps refusing is not asked again for 30 s. Waymark's cookie-free requests behind such a proxy use a cookie-free twin of the profile's session, so answering the proxy never sends the profile's cookies. SOCKS with credentials, which Chromium cannot answer, is refused at startup. Passwords never appear in the ledger, the log, `profiles`, `tabs` or errors (`http://user:***@host:port`).
- **A load the proxy refused says so:** `NAVIGATION_FAILED` as before, with `profile`, `proxy`, `via` (`profile proxy`, `proxy.rules[N]`, `proxy.default`) and a hint that the proxy failed, not necessarily the site.
- **Mistakes stop startup** naming the setting (an invalid profile name, a proxy that does not parse, `default` redeclared), rather than running with traffic going the wrong way. With the Chrome driver, a proxy with a user name and rules falling back to the system proxy are refused, and Waymark's own requests to proxied addresses fail with `USAGE` instead of going out directly.
- Tests: `tests/profiles.test.ts` (parsing, matching, the generated PAC evaluated against the TypeScript routing, plans, redaction), `tests/profile_tabs.test.ts`, CLI cases; `npm run test:profiles` runs `tests/profiles_e2e.ts` (desktop app in process: separate sign-ins, popups keep their profile, rules, a proxy with a user name for tabs, download and auth_status, a dead proxy named, session cookies restored per profile after a restart) and `tests/profiles_chrome_e2e.ts`.

### Drag and challenges in frames (#18)

- **`act` drags.** `{"kind": "drag"}` presses, moves and lets go: from `ref` to `to` (another ref), from `ref` by `dx`/`dy` pixels (a slider: `{"kind": "drag", "ref": "e7", "dx": 182}`), or from `from` to `to` as viewport points (CSS pixels from the viewport's top left corner, as in a screenshot at scale 1, for widgets drawn on a canvas with no ref). Refs inside frames work: their boxes are in the page's viewport. The path is the one the local slider solver already used (`HumanDrag`): the pointer provider travels to the start, holds a moment, eases into the target a few pixels past it and back with a slight wobble across the path, and lets go; pacing applies, the dashboard counts the pointer paths, and the ledger records `drag` with both ends. The start is scrolled into view; both ends must then be on screen (a drag cannot scroll while it holds), else the call fails with `USAGE` before the button goes down. Malformed drags (no start, no end, both `to` and `dx`/`dy`, a point that is not `{x, y}`) fail at once with an example. CLI: `waymark drag [PAGE] REF --to REF|X,Y` or `--dx N --dy N`. `HumanDrag` overshoots along the drag's own direction, so vertical and diagonal drags work; horizontal sliders move as before.
- **A slider inside a captcha frame is a slider.** Widget detection (drag hint and grip, text image, ordered clicks) only looked at the page's own document, so a slider drawn in a provider's frame (Tencent captcha on smzdm) was always `interactive` and the local attempt never ran. Now the challenge frame is searched the same way; in a provider's frame (an address with captcha, reCAPTCHA, hCaptcha, Turnstile or GeeTest) a grip needs no challenge words around it. A page that is a challenge and has frames is looked into too, and a widget found there wins over `interactive`. The local slider, text and ordered-click attempts find and mark their elements in that frame, while screenshots and the mouse stay on the page.
- **The grip is in the snapshot.** Elements with `role="slider"` are listed, and a grip detection found is listed even when it is a bare div, as `slider "(challenge slider handle)"`, so an agent has a ref to drag.
- **Tencent's drag_ele template** (`captcha.gtimg.com/.../drag_ele.*.html`: two triangular cut-outs on a generated picture, which the local gap matching does not solve) is recognised as a slider and goes straight to `ai_recovery_required`; its `detail` says to drag with `act` or hand it to a person with `human_start`.
- The `next` of an `ai_recovery_required` job names `act {"kind": "drag", ...}` for sliders and puzzle pieces.
- Tests: `tests/drag.test.ts`; `npm run test:drag` (tests/drag_e2e.ts) drags on a local page (ref to ref, by offset, between points, refused off screen) and classifies and drags a slider in a cross-origin captcha frame; new cases in `cli/tests/test_cli_io.py`.

## v0.7.6 — Windows + Claude Code verified on a real machine; setup remembers `--dir`; clear permission errors

- **`waymark setup --dir DIR` is remembered.** After a successful setup the CLI writes `install.json` (`{"app_dir": ...}`) into `WAYMARK_HOME` (`~/.waymark`). `start`, `doctor` (and `stop`, which finds the running app through `app.json` as before) use it only when nothing else matches: the lookup order stays `--app-dir`, `WAYMARK_APP_DIR`, `WAYMARK_HOME/app`, the current folder, and the recorded folder comes last. A record that points at a folder that is gone or is not a Waymark app is ignored. Previously `waymark start` after `setup --dir` failed with `Waymark app not found` unless `--app-dir` or `WAYMARK_APP_DIR` was given.
- **An unreadable app folder says so.** When reading `<app>/package.json` raises `PermissionError` (on Windows: the app was installed from an administrator terminal, so its files grant only SYSTEM and Administrators), `start` stops with `No permission to read <app>\package.json. If Waymark was installed from an administrator terminal, run: icacls "<app>" /reset /T (or install it again from a normal terminal).` instead of `Waymark app not found`, and `doctor` shows the same text on its `App directory` row. Elsewhere the hint points at an install done with `sudo`.
- **Docs, from a real run of Windows 11 + Claude Code 2.1.336 with 0.7.5 from PyPI** (Python 3.12.10 and Node.js 22.23.5 installed with winget; about 3 minutes from a machine without either):
  - [windows-claude-code](docs/quickstart/windows-claude-code.md) (both languages) is marked verified and gains the winget commands and the Store `python` placeholder, a note to run setup and start from the same normal terminal, `setup --dir` with `--app-dir` for 0.7.5, the expected `claude mcp list` line, the `⏸ Pending approval` state of `--scope project` and the `--mcp-config .mcp.json` fallback, the folder-trust prompt and `/mcp` showing 18 tools, and troubleshooting for `Waymark app not found` after setup (`--dir`, administrator install with `icacls ... /reset /T`) and for `npm.ps1` blocked by the execution policy. [windows-codex](docs/quickstart/windows-codex.md) gains the winget commands. The quickstart table lists the path as verified.
  - All eight quickstarts and the quickstart README: click the AI status pill only when the AI panel is closed (it is open on first start); give your own agent two messages (fill, then Pause AI, then set the title once more), because a single prompt writes again too fast to pause by hand; and show what the agent receives for the refused write, the `PAUSED` JSON inside the `UNTRUSTED_PAGE_CONTENT` wrapper.
  - [local-data](docs/local-data.md) (both languages): the ledger lives in `APP/data/electron-audit/`, not in `WAYMARK_HOME`; how to start a demo from a clean ledger; the new `install.json`.
  - `docs/images/handoff-4steps-{zh,en}.png` are replaced by screenshots of the real Windows + Claude Code run (fill with the AI badge, Pause AI with the verbatim refused write, Severity changed in the same tab, the fill step with its snapshot ID and SHA-256 in the Agent manager).
- Tests: `cli/tests/test_setup.py` covers the recorded folder (written by setup, used last, ignored when stale or malformed, never ahead of `--app-dir`, `WAYMARK_APP_DIR`, `WAYMARK_HOME/app` or the current folder) and the permission message from `find_app_dir`, `start` and `doctor`; setup tests now run with a temporary `WAYMARK_HOME`.

## v0.7.5 — `waymark demo`, quickstarts per system and agent, what Waymark stores locally

- **`waymark demo`.** A local hand-over demo in the CLI. It serves a mock QA ticket that ships in the package (`demo_assets/ticket.html`: Acme Shop, QA-1042, bilingual labels, fake data, no external requests; served from 127.0.0.1 on a random port with `default-src 'none'` and `form-action 'none'`) and connects to the running Waymark as an MCP client whose `initialize` carries clientInfo `waymark-demo`, so the ledger attributes its steps like any other MCP client's (source `mcp-client`, no identity headers). It opens the ticket in a new tab, takes a snapshot, fills title, steps to reproduce, expected result and severity High in one `fill`, and never submits. The person then pauses, edits and finds the step in the Agent manager; Enter makes the agent write the title again and prints Waymark's answer verbatim (`PAUSED` while paused); `q` quits. `--lang zh|en` (default: the system language, the Windows UI language included), `--port N`. The demo never starts Waymark (it says to run `waymark start`) and refuses to run while Waymark is paused (exit 4), leaving that pause alone.
- **`waymark demo --auto`** for CI and scripted checks: fill; pause through the existing `POST /api/control`; the next write must fail with code `PAUSED` and the message `The user has paused automation in Waymark; wait for the user to resume before retrying.`; the pause state it found is put back in a `finally`; then this run's fill is read back with `audit get` (a successful `fill` on the ticket tab by `waymark-demo` from `mcp-client`, with `basisSnapshotId` and `basisSnapshotHash`), the SHA-256 of the stored snapshot's text is recomputed and must equal the hash, the cockpit ledger lists the fill and no later fill, the refused write is in the ledger as an `mcp.call` with code `PAUSED`, and a new snapshot must show the three texts exactly as filled and severity High. Exit 0 only when all of it holds, 3 otherwise.
- **The CLI's MCP client can name itself.** `Client(..., client_name=...)` sets clientInfo (default `waymark-cli`, unchanged); `end_session()` closes a stateful session.
- **`waymark setup --archive FILE`** installs the app from a local source `.tar.gz` with one top-level folder (`git archive --format=tar.gz --prefix=waymark-browser/ HEAD`) instead of downloading, with no fallback to another ref; `--ref` now also takes a commit. Every install writes `.waymark-source.json` (GitHub ref or archive path, and the archive's SHA-256) into the app folder.
- **Docs.** README and README.zh-CN open with the hand-over (Pause AI, Agent manager) and link a quickstart per path: [docs/quickstart](docs/quickstart/README.md) (Windows / macOS × Claude Code / Codex, each with checks, steps, expected output and known failures, and how that path was verified). [docs/local-data.md](docs/local-data.md) lists every file Waymark writes (ledger, snapshots, screenshots, profile, session-cookie copy, settings, downloads, logs), how long each stays and how to delete it, and where the model-provider boundary is. READMEs carry the MCP Registry `mcp-name` line.
- **CI.** `.github/workflows/quickstart.yml` installs the wheel built from the checkout on `windows-latest` and `macos-latest`, runs `waymark setup --archive` on a `git archive` of the same commit, starts Waymark on port 9590 with its own `WAYMARK_HOME`, and runs `waymark demo --auto`. `npm run test:demo` (tests/demo_e2e.ts, Linux CI) runs the demo against the real Electron app on a random port with its own data, checks the paused-start refusal, then reads the ledger, the stored snapshot and the page back independently.
- Tests: `cli/tests/test_demo.py` (a fake Waymark with MCP sessions, pause, ledger and snapshot hashing that loads the served ticket page).

## v0.7.4 — the takeover card shows the controls a page declares; the recovery hint offers human takeover (#18)

- **The takeover card lists the controls the page declares.** While a person holds a challenge (`human_takeover`), its card in the Waymark window shows, for the main document and for its frames (child documents) added up, the control roles the browser itself reports (its accessibility tree: native elements and explicit ARIA roles, e.g. `slider 1 · button 2`), plus rendered canvas and img elements and focusable nodes without a role. Read again with **Read again**. Only counts, by role: no names, values, refs, selectors, coordinates or images. Reading is passive (CDP frame tree, DOM snapshot and accessibility tree in sessions of their own, detached afterwards; no script in the page, nothing focused or clicked, the challenge broker not involved), bounded to 4 s, and served by `GET /api/challenges/:id/controls` only during `human_takeover`; a read that completes after the person handed the job back is discarded. The counts are not part of the job, MCP or the CLI.
- **Unknown stays unknown.** This is not challenge detection and says nothing about what kind of challenge a page is; the card says so. A frame that cannot be read in time or at all is counted as unreadable (`Frames (1 of 2 read)`), never as empty, and a page that cannot be read shows "The controls cannot be read right now" without touching the takeover buttons. A page that only draws a canvas or an image declares no controls, and is shown that way.
- **The AI recovery hint names the human handoff.** When a challenge reaches `ai_recovery_required`, `next` still says to snapshot, solve with `act` and report `ai_resolved` / `ai_failed`, and now adds: if the verification needs a person, call `challenge {"action": "human_start", "id": …}` now, have the person complete it in the Waymark window, then verify the business result.
- Tests: `tests/declared_controls.test.ts`, a new case in `tests/challenge_recheck.test.ts`; `npm run test:controls` (tests/declared_controls_e2e.ts, in CI) reads local forms and frames in Chrome.

## v0.7.3 — runs on macOS; tabs close for real, the CLI reads every reply, a failed open names its tab (#13, #14, #15)

### macOS (#13)

Waymark had only run on Windows and Linux. On macOS:

- **`fill` clears the field first.** It cleared with Control+A, which on macOS moves the caret to the start of the line, so the new value was typed in front of the old one. Select-all and the opt-in system clipboard's paste now use Command on macOS (`src/platform.ts`) and Control elsewhere, as before. The `act` description and `waymark press --help` name `ControlOrMeta+A` for agents that want select-all on any system.
- **A menu bar.** The app set no application menu, and without one macOS routes no Cmd+C/V/X/A/Z to page fields and no Cmd+Q, Cmd+H or Cmd+M. macOS now gets the Waymark, Edit and Window menus (standard roles, labelled in the UI language); Windows and Linux still have none. The Window menu has no Close item: Cmd+W closes the tab.
- **Traffic lights inside the tab strip.** They are placed in the middle of the 40 px strip, and the strip leaves room for them. Switching between light and dark mode no longer calls `setTitleBarOverlay`, which macOS windows do not have (an error in the main process).
- **Mac shortcuts.** Back and forward are Cmd+[ and Cmd+]; Option+Left/Right reach the page again, where they move the caret by a word. Tooltips and the shortcut list show ⌘T, ⇧⌘B, ⌃Tab… instead of Ctrl+.
- **Pages keep rendering when another window covers Waymark's** (Chromium's `MacWebContentsOcclusion` is off, like `CalculateNativeWinOcclusion` on Windows), and `waymark start` brings the window to the front instead of leaving it behind the terminal.
- `waymark setup` on a python.org Python without CA certificates says to run `Install Certificates.command`; on every system, a GitHub that cannot be reached is reported as such (no traceback, no retry on main). Chrome installed in `~/Applications` is found.
- CI runs on `macos-latest`: unit tests, the Chrome end-to-end tests, the CLI's `doctor` / `start` / `stop` around `npm run test:electron`, and the in-process, downloads, provenance and localization end-to-end tests against the real Electron app; the CLI tests also run on macOS. README, README.zh-CN and cli/README (PyPI): a macOS section.
- Tests: `tests/platform.test.ts`; `cli/tests/test_setup.py` for the download errors.

### Tabs and v0.7.2 field reports (#14, #15)

Tabs the runtime did not create (#14):

- **`tabs close` and `tabs active` work on every tab of the window.** Only tabs opened through the runtime's own factory were known to the desktop shell; for a tab opened by a `target=_blank` link, `window.open`, or the user's address bar or new-tab button, `close` did nothing yet returned `{"closed": N}` and dropped the tab from `tabs`, leaving it open in the window and invisible to agents; `active` did nothing. Waymark now finds the shell's tab for any page by its DevTools target id (`webContents.fromDevToolsTargetId`, the lookup the shell already offers for close reasons and external links) and remembers it (src/app/shellTabs.ts).
- **A close that did not happen is not reported.** `tabs close` waits for the page to be gone (up to 5 s) and otherwise fails with `TIMEOUT`, `page` and a hint; the tab stays listed. A tab the shell cannot name is closed through its own DevTools target instead of being forgotten, and `active` on one fails with `PAGE_CLOSED` instead of doing nothing.

From v0.7.2 field reports (#15):

- **The CLI no longer loses replies whose text has Unicode line separators.** Server-sent events were split with `str.splitlines()`, which also breaks at U+2028, U+2029 and U+0085 (and `\v`, `\f`, `\x1c`–`\x1e`). JSON leaves the first three unescaped, so page text with one of them cut a `data:` line in two, its JSON was dropped, and the CLI said `No response to tools/call` although the call had succeeded. Lines now end only at CR, LF and CRLF, only one space after `data:` is removed, as the SSE format specifies, and a control character left raw inside a string no longer drops the message. (The stdio bridge reads lines through Python's text I/O, which splits on CR and LF only, and was not affected.)
- **A new tab that fails to load names itself.** `tabs new` (CLI `open`) and `navigate` into a new tab kept a tab on the browser's error page when the address could not be loaded (`net::ERR_…`) but did not say which. The error now has code `NAVIGATION_FAILED` (`TIMEOUT` when the load timed out), `page` with the tab id and a hint on closing or reusing it; the tab stays open, since its error page shows a person what went wrong, and belongs to the caller (`openedBy`, its current tab). The ledger's `mcp.call` entry is recorded on that tab. New error code `NAVIGATION_FAILED` (CLI exit code 1).
- **`auth_status` recipes for bilibili.com, xiaohongshu.com, douyin.com, zhihu.com and taobao.com**, from each site's own "who am I" call or sign-in redirect. Not yet checked against real accounts, so they report `"recipe": "unverified"` and confidence `medium`; docs/auth-status.md says what each one expects and how to add a recipe for another site.
- **`whoami` tells a CLI caller how to name itself.** An unidentified CLI call (for example over SSH, where the agent's environment markers do not reach the remote shell) is told to pass `--agent NAME` or set `WAYMARK_AGENT`; MCP callers' hint mentions the CLI options too.
- **`browser.executablePath: "auto"` takes `WAYMARK_CHROME` first**, and the headless-Chrome e2e scripts all use `"auto"`, so they run on machines whose Chrome is not in one of the usual paths.
- Tests: `tests/tab_close.test.ts`, `tests/whoami_hint.test.ts`, new cases in `tests/auth_probe.test.ts`, `cli/tests/test_sse.py`; `npm run test:tab-close` (tests/tab_close_e2e.ts) checks #14 and the failed open in the desktop app, in-process and with the Playwright driver.

## v0.7.2 — challenges found when they appear, and open jobs follow the page (#11, #12)

Challenge detection (#11):

- **Verification pages drawn after the page settled are found.** Detection ran only once a navigation or action settled, so a page that turned into Baidu's security check by script on the same address (tieba) was never registered. Now `read`, `snapshot` and `act` (before its step) take a cheap look at the page first (one small evaluate: title, text length, challenge words, CAPTCHA fields and widgets, frames); when that changed since the last look and shows a sign of a challenge, or a job is open on the page, the full check runs. An unchanged page costs only that one evaluate. Waymark's own pages are still skipped.
- **The title counts.** A title that is the challenge's name (for example, a security check titled with the site name on Baidu or Douban, or simply "Security check") is a signal, also before the widget's text exists.
- **Fewer false positives.** Text, slider and ordered-click widgets are detected as before. Anything else counts as a challenge only when the page is one: challenge words on a short page, a visible challenge widget, a title naming the challenge on a page of modest length, or a reCAPTCHA/hCaptcha/Turnstile frame. An article or help page that mentions a CAPTCHA (which 0.7.1 registered as `interactive`) no longer is one.
- **Agents are told.** `read` and `snapshot` results carry `challenge: {id, kind, status, origin, detail, updatedAt, next}` while a job is open on the page (and once when a check has just closed one), with `next` saying what to do, instead of returning the verification page as if it were data.
- A page first registered as `interactive` (title only, widget not drawn yet) whose slider, ordered-click or text-image widget appears later is reclassified and tried locally once, within the OCR budget (`challenge.reclassified`).

Open jobs and empty documents (#12):

- **An open job is checked against the page again** on every navigation and settled action, and on a read or snapshot after the page changed, instead of blocking re-detection for good: signals gone → `resolved_unverified` ("The challenge signals are no longer on the page …"); still there → the same job with a new `updatedAt` and `checkpointUrl` (`challenge.still_present` in the ledger); the tab left the job's origin → the job is closed and the new page is checked afresh. Jobs a person holds (`human_takeover`) or a local attempt is running on are left alone.
- **A document emptied into a frame still has a surface.** `read` of a document without text reads its frames (each after `[frame N: address]`, with `frames` and a `note`), or says that the page is empty and what to do. `snapshot` lists the interactive elements inside frames (other origins too) under `Frame N: address` lines when the page has none of its own or a challenge is open; their refs (numbered with the page's, `refs[ref].frame`) work with `act`. The check also looks into the frames of a (nearly) empty document, so a challenge moved into a frame keeps its job open.
- docs/architecture.md describes when detection runs, how open jobs follow the page, and the interactive recovery loop (observe → act → `ai_resolved` / `ai_failed`), including empty documents.
- Tests: `tests/challenge_recheck.test.ts`; `npm run test:challenge` (tests/challenge_recheck_e2e.ts) with local fixtures for a verification inserted 1.5 s after settling and a document emptied into a cross-origin frame.

## v0.7.1 — a minimized or locked window no longer leaves agents with empty pages

Found by running DeepSeek V4.1 Flash on real tasks against Waymark on a locked machine:

- **Pages that load while the window is minimized or the screen is locked get a real viewport.** Chromium gave such a page a 0x0 viewport, so it laid out with no room (snapshots came back empty, clicks and fills found nothing) and screenshots failed with "Cannot take screenshot with 0 width". When a call reaches such a page, Waymark now sizes it by emulation to the window's last real page area; the size holds across the page's navigations and is dropped once the window is on screen again.
- **Screenshots while the window is out of sight** are tried for 8 s and otherwise fail saying the window must be on screen and that `snapshot` and `read` work without it, instead of hanging for 15 s or reporting a 0 width. (Chromium draws no frames for a minimized window.)
- **"Electron page target not found" when opening a tab.** A new tab was recognised only by a token in its `about:blank#token` address, and that in-document navigation of the initial blank page does not always reach Playwright, so the tab existed but the call failed. It is now also recognised by its DevTools target, and the wait for its page is 30 s (was 10 s), since on a busy machine with little free memory a new renderer can take longer.
- **`wait` with both forms at once** (`{"for": "selector", "selector": "#list"}`, with or without the same `value`) is one condition, not a USAGE error.
- **`fill` takes one field as `ref` and `value`**, like `click` and `type` (`{"kind": "fill", "ref": "e4", "value": "Tom"}`), besides `fields`.

## v0.7.0 — fewer round trips: tabs by default, lenient arguments, every refusal says what to do next; sign-in status per site

Which tab a call is about (A):

- **`page` is optional.** A call without `page` goes to the tab this agent session used last, or to the only tab it opened. `navigate {url}` with no tab of its own opens one for the session. Reads (`snapshot`, `read`, `wait`, `screenshot`) by a session with no tab of its own fall back to the tab shown in the window; `act`, `evaluate`, `download` and back/forward/reload never do: they fail with `PAGE_REQUIRED` and the list of tabs, so an agent never types into a tab a person is using. Results say which tab: `page`, and `pageFrom` (`session`, `only-tab`, `active`, `new-tab`, `opened`, `url`) when it was not given. Sessions are told apart by their session (MCP session, `X-Waymark-Session`, the CLI's `--session`); a caller Waymark cannot identify keeps the old behaviour.
- **Words for tabs.** `page` also takes `"current"`, `"opened"` (the tab your last step opened), `"active"` (the tab shown in the window) and `"url:<part of the address>"` (one of your tabs; several matches fail with `AMBIGUOUS_PAGE` and the candidates).
- **Lenient arguments.** `wait {ms}`, `{text}`, `{noText}`, `{selector}` or `{url}`, each with an optional `timeout`; the result adds `waitedMs`, `url` and `title`. `navigate {url}` needs no `action` (`"goto"` and `newTab: true` also work). `tabs` without an action lists; `open` and `activate` are accepted. `act` `fields` may be an object, `{"e4": "Tom"}`, and values may be numbers or booleans. The older forms (`wait {page, for, value}`, `navigate {action: "url"}`, `fields: [{ref, value}]`) keep working. Arguments that still cannot be understood fail with `USAGE` and a corrected `example`.
- **Nothing silently ignored.** `snapshot` with `mode: "full"` or `depth` says in `note` that they are not supported; `read` with `format: "markdown"` returns `format: "text"` and says markdown is not implemented yet.

Errors, closed tabs and stale refs (B):

- **Error codes.** A failed call keeps its `error` string and adds `code` and the data needed to go on: `USAGE`, `PAGE_REQUIRED`, `PAGE_CLOSED`, `PAGE_UNKNOWN`, `AMBIGUOUS_PAGE`, `STALE_REF`, `PAUSED`, `HUMAN_TAKEOVER`, `CONNECTION_LOST` (with `mayHaveTakenEffect`), `PAGE_SCRIPTS_OFF`, `TIMEOUT` (src/errors.ts). The ledger's `mcp.call` entry records the code.
- **Closed tabs explained.** A call on a closed tab says who closed it (the user, which agent, the page itself, a crash, or a lost connection), how long ago, what it showed (title, and address with secrets masked), the caller's other tabs, the tab shown in the window, and how to reopen it. Messages still start with `Unknown or closed page: N`. When a session's current tab was closed by someone else, its next page-less call is told so (`PAGE_CLOSED`) instead of being moved to another tab; a tab it closed itself is just forgotten. In the desktop app the shell reports user closes (tab strip, Ctrl+W, tab menu), pages that close themselves and renderer crashes; closes Waymark did not make itself are in the ledger as `tabs.closed`.
- **Notices.** What happened to a session's tabs since its last call (`tab_closed`, `tab_crashed`) comes once, with its next result, as `notices`.
- **Stale refs explained.** `STALE_REF` gives a `reason`: the page `navigated` (with `navigatedTo`), the element was `removed`, the ref belongs to another tab (`other-page`), or the page has no snapshot yet. A ref whose element is gone now fails at once instead of after the 5 s locate timeout. Messages still start with `Stale or unknown ref`.

CLI (C):

- **UTF-8 on every console**, set up before arguments are parsed (argument errors that echo non-ASCII text included). An explicit `PYTHONIOENCODING` is respected, with characters it cannot hold escaped. `--ascii` or `WAYMARK_ASCII=1` (automatic when the output cannot hold Unicode) prints JSON with `\uXXXX` escapes. The stdio MCP bridge always writes ASCII JSON, which costs a model nothing.
- **Arguments without JSON quoting.** `waymark call TOOL key=value ...` (typed by the tool's schema), `key:=json`, `key==text`, dotted keys nest (`fields.e4=Tom`); `@args.json`, `--args-file args.json` and `-` read the JSON from a file or stdin (UTF-8, or UTF-16 with BOM as Windows PowerShell writes it). `type` and `paste` take `--text-file PATH|-`.
- **PAGE is optional** in page commands: `waymark click e12`, `waymark read --grep price`, `waymark goto https://...`.
- **Exit codes by error code:** 2 bad arguments or no tab, 4 paused, 5 tab closed or unknown, 6 stale ref, 7 connection lost, 1 other failures. The error's hint is printed on stderr.

Sign-in status (E):

- **`auth_status`: signed in or not, as each site sees it.** One call checks several sites (`sites` left out: the sites with a recipe that have cookies, plus `auth.sites` from the settings file). A site with a recipe gets one GET with its own cookies, outside every tab, without running page scripts and without following redirects, matched against the recipe (`probe:recipe`); a site without one, given as an address, is fetched with and without cookies and compared (`probe:compare`); `mode: "cookies"` reads cookie metadata only and sends nothing. Each site has `state` (`logged_in`, `logged_out`, `unknown`, `skipped`), `confidence`, `method`, `evidence` such as `GET /settings/profile → 200` and, when signed in, `session` (the session cookie's expiry; `serverExpiry: "unknown"`). In the desktop app probes go through the browser's own network stack (the tabs' proxy, TLS and cookies), as downloads now do too, so a machine behind a system proxy gets answers instead of time-outs. This fixes the "Waymark logs me out on restart" misreading: GitHub keeps `logged_in=yes` long after `user_session` has gone, and the probe sees the redirect to `/login`. Answers are reused for 60 s (`refresh: true` asks again); at most 4 sites at a time, 8 s per site, 256 KB per body; bot checks are reported as `unknown`, never as signed out. docs/auth-status.md.
- **Recipes.** Built in for github.com, google.com (myaccount.google.com), x.com and claude.ai, checked against signed-in and signed-out profiles. A recipe marked `verified: false` answers with confidence `medium`. The owner adds or replaces recipes in `auth.recipes`; invalid ones are reported in `warnings`.
- **Privacy.** Cookie values are never returned, logged or written to the ledger; cookie names only for a recipe's declared session cookies (other sites get counts). The account name comes only with `account: true` and never goes to the ledger, which records `auth.check` with each site's host, state and method and the time taken; `mcp.call` records how many sites, not which. `Set-Cookie` in a probe's answer is written to the browser's cookie store, so sites that rotate their session id on every request keep their session. Refused while paused (`PAUSED`); sites a person is solving a challenge on are `skipped`.
- **Did sessions survive the restart?** The first `auth_status` after Waymark starts includes `cookieRestore`: when the desktop app restored its session-cookie snapshot, how old the snapshot was and how many cookies came back (or `snapshot: "none" | "stale" | "disabled"`).
- **CLI:** `waymark auth [SITE...] [--offline] [--refresh] [--account] [--json]` prints one row per site (SITE, STATE, EXPIRES, HOW).

## v0.6.1 — agents see what their steps did; idle behaviour under agent control; downloads; safer external links, sturdier setup and stdio

What agents are told after acting (#6):

- **Tabs opened by a step are reported.** When `act` (a click, `press`, a form submit, ...) opens a tab, the result has `opened: [{ id, url, title }]` and a `note` saying where to continue; `changes` still describe the page acted on. The acting agent is recorded as the tab's opener (`openedBy` in `tabs`, a `tabs.new` ledger entry with the page and action it came from). Steps that open nothing return no `opened` or `note`.
- **`type` without a ref fails when nothing editable has focus.** It used to report `ok` while the keystrokes went to a button or nowhere. Text fields, textareas, contenteditable, `role=textbox`, design-mode documents and iframes still take text at the caret; `type` with a ref is unchanged.
- **Field values in snapshots and changes.** Text fields show `filled value="..."` (cut at 60 characters, with the full length), so an agent can check what it entered, including input-method text and autocomplete, without submitting. Password, payment-card (`cc-*`), one-time-code, `*-password`, file and similarly named fields still show only `filled`. The ledger's copy of a snapshot keeps only filled/empty, as before: values are still never recorded.
- **Names for icon buttons and image links.** An element with no text now takes its name from its content (image `alt`, `aria-label` of a part, SVG `<title>`); with none of those, Waymark infers one and marks it in parentheses: `"(tooltip: ...)"` from `data-tooltip`/`data-title`, `"(icon: search)"` from an icon class or `<use href="#icon-search">`, `"(link: /path)"` from the address (secrets masked), `"(image: file)"` from the image file. Inferred refs carry `nameInferred: true`. Existing ARIA names, labels and titles are kept as they are.
- **CLI.** `waymark tabs` shows which agent opened a tab.

Idle behaviour (#8):

- **An idle tick never runs beside an agent call any more.** A tick that ran past its 20 s limit used to be dropped from tracking while it kept running, so the agent's next call did not wait for it and its undo (back, then a reload of the old address) could overwrite the agent's own navigation. Now the 20 s watchdog only tells the tick to stop; the tick undoes itself before the next tick is scheduled; every page operation in a tick is cut off after 8 s (and a navigation that times out is stopped, so it cannot commit later); and an agent call always aborts idle behaviour and waits until the undo has really finished. A tick cut off part-way through a step is still recorded in the ledger (`status: "warning"`, `detail.cutOff`).
- **The undo never overrides someone else's navigation.** If the page is no longer where the idle visit left it (the user or the page navigated), or an agent call or the user holds the page, Waymark leaves it there, records `restored: "skipped"` and stops visiting from that origin. The agent's next `snapshot`, `read` or `act` result carries `idle: { restored, url, agentUrl, reason }` whenever an idle visit could not leave the page exactly as the agent saw it.
- **Idle clicks stay off SPA cards.** Clicks "on page background" are refused on any layer that is interactive, an ARIA widget, has a pointer cursor or navigation attributes (`data-href`, `data-url`...), or sits inside a card: a box smaller than half the view that holds a link, button or image, or whose class names it a card, item, cover, feed and the like.

Agent tools (#6, second section):

- **`fill` takes `REF=VALUE`.** `waymark fill 14 e1=Tom e3=a@b.com` works alongside the older `REF VALUE` pairs (only the first `=` splits). Malformed input fails at once with an example, in the CLI before it connects and in `act` before the step waits on pacing, instead of "Stale or unknown ref e1=Tom" seconds later.
- **Examples in `--help`** for `waymark` and for `fill`, `type`, `read`, `screenshot`, `tabs` and `eval`.
- **Tab ownership.** `tabs` marks your tabs `(yours)`; `tabs --mine` (MCP: `tabs { action: "list", mine: true }`) lists only the tabs this agent and session opened; `tabs close PAGE` and `tabs activate PAGE` sit beside the top-level `close`.
- **`read` in parts.** `offset` starts that many characters in and a truncated result gives `nextOffset` (the CLI prints the command for the next part); `grep` keeps only matching lines as `LINE: text` (case-insensitive substring, or `/regex/flags`).
- **Screenshots back to a remote CLI.** `screenshot --out FILE` writes the image on the CLI's machine (`-o -` writes raw bytes to stdout, `--base64` prints base64); `--max-width N` (MCP `maxWidth`) captures it at most N pixels wide, e.g. a 2560 px HiDPI view at 1200. Results report width and height.
- **Fast typing on chosen sites.** `browser.fastInputSites` (URL substrings or `/regex/`) uses the fast keyboard for `type` and `fill` on those sites; everywhere else typing stays human-paced.
- **Page scripts, off by default.** A new `evaluate` tool and `waymark eval` run JavaScript in a page only when the owner sets `browser.allowPageScripts`; the ledger records the script's length and hash, never the script or its result (docs/page-scripts.md).
- **Reconnects after sleep/wake.** When the app's DevTools connection drops, or stops answering after a quiet spell, Waymark connects again: tabs keep their ids, refs and openers, and calls wait for the reconnect instead of failing with "Electron page target not found". A step that was running when the connection dropped fails with a message saying it may or may not have taken effect; it is never repeated.
- **Downloads.** A new `download` tool and `waymark download PAGE URL|REF [--out FILE|DIR|-]` fetch one file by explicit address or link ref with the tab's cookies, into an isolated `data/downloads/<id>/` folder, with a cleaned file name, a size limit (50 MB) and a time limit (60 s); the page runs nothing and the file is never opened. A scanner the owner configures (`downloads.scanCommand`) checks each file, and a flagged or unscannable file is quarantined and never handed out; without one, files are reported as not scanned. The CLI brings the bytes to its own machine in parts and checks the SHA-256; `waymark downloads` lists, gets and deletes saved files (docs/downloads.md).
- **Local calls skip proxies.** CLI calls to a Waymark on 127.0.0.1 or localhost no longer go through a system or `HTTP_PROXY` proxy (on Windows, proxy bypass rules did not cover 127.0.0.1).

Fixes since 0.6.0 (#4, #5):

- **External app links need a person or a direct navigation (#4).** Links to other apps (`mailto:` and any other non-web scheme) are handed to the operating system only for the tab's own direct navigation (the address bar, `waymark goto`, `navigate`) or within 5 seconds of a click or key press in that tab. Without that, a page cannot launch an app through script or a redirect, and a popup to another app is always refused.
- **`waymark setup` checks Electron before it says Done (#5).** If `node_modules/electron` has no executable (a blocked or interrupted download), setup runs Electron's installer once more and otherwise stops with the exact command to run and the `ELECTRON_MIRROR` hint, instead of reporting success and failing at `waymark start`.
- **`waymark mcp --autostart` keeps stdout clean (#5).** Starting the app (and any build it runs) now happens in a child process whose output goes to stderr, so stdio MCP clients no longer receive non-JSON lines on the protocol stream. The README shows the `python -m waymark_browser mcp --autostart` form for Windows when the `waymark.exe` launcher is blocked.

## v0.6.0 — agent provenance, insights, a fuller CLI and a lighter app

- **Every step knows its agent.** Ledger entries record the actor: agent (Claude Code, Codex, WorkBuddy, CodeBuddy, Cursor, Gemini CLI, a declared name, `human`, or `unknown`), how it was identified (declared, MCP clientInfo, the agent's environment, User-Agent, terminal, local UI), its session, window and the tool call. Nothing is guessed. Clients that initialize get their own MCP session, so two windows of one agent stay apart; stateless callers still work and can name themselves with `X-Waymark-*` headers or `?agent=` on the MCP URL. Tabs an agent opened carry its name in the tab strip. See [docs/provenance.md](docs/provenance.md).
- **Agent manager** (Ctrl+Shift+M, `/agents`, `waymark manager`): agents → sessions → tabs → every step, with the tool call, timing, errors, a screenshot of the page after each step and the snapshot it acted on. Opens in its own window that agents cannot reach.
- **Insights** (Ctrl+Shift+D, `/insights`, `waymark stats`): what Waymark did for the agents (ddddocr runs and success, human pointer paths, keystrokes, idle behaviour, pacing, CAPTCHAs and hand-offs), agents compared, daily trend by agent, weekday × hour heat map, token estimates (labelled, with formulas and configurable assumptions) next to usage agents report, and suggestions: failure hot spots, stale refs, snapshots of unchanged pages, URLs and step sequences worth scripting, slow sites, CAPTCHA hot spots, oversized reads, long sessions. Metrics and rules are a registry, easy to extend.
- **MCP tools** `whoami`, `report_usage`, `stats`, `screenshot`; `name_session` takes `agent` and `window`.
- **CLI.** `activate`, `screenshot`, `whoami`, `name`, `agents`, `sessions`, `session`, `stats`, `insights`, `usage`, `manager`, `dashboard`, `prune`; `--agent`, `--session`, `--window` on every command, with the agent detected from its environment (`AI_AGENT`, `CLAUDECODE`, `CODEX_*`, `WORKBUDDY_*`, ...) and `human` in a terminal. `waymark mcp` keeps the MCP session so the real client's name identifies it.
- **Privacy.** Credential-like URL parameters are masked in the ledger; screenshots are local JPEGs with their own retention (14 days); `audit.retentionDays` and `waymark prune` remove old entries. Values typed or filled were never recorded and still are not.
- **Lighter, not slower.** The agent runtime runs inside Electron's main process (one JS runtime instead of two, `waymark start` launches Electron directly), its young generation is capped, the network service is a thread, the OCR model is ready as soon as an agent connects instead of on the first CAPTCHA and leaves after 20 idle minutes, OpenCV is only imported when used, the ledger streams from disk, trace screenshots never hold up the agent, and a snapshot-hash map that grew with every snapshot no longer does. On Windows: idle −22% (level with Chrome), peak −12%, first CAPTCHA 2.07 s → 0.74 s, cold start 2.0 s → 1.5 s. Benchmark and method in [docs/memory.md](docs/memory.md) and `benchmarks/memory/`.
- **CAPTCHAs that are not one still image.** The challenge input layer now samples frames instead of sending ddddocr a single screenshot. Slider puzzles that draw the gap only while the handle is held are solved by holding the handle, comparing the frames before and during the press to find the piece and the gap, and dragging with an eased, slightly overshooting path (with a DOM read-back correction when the piece is an element). "Click these in order" challenges read the prompt from DOM text, a still image or a prompt that plays its items one by one (kept in order across a mid-cycle start), find the candidates with ddddocr's detector, match by text and fall back to a multi-scale shape search. Text images that blink their characters in one at a time are merged into one frame before OCR. New challenge kinds `slider` and `click_sequence`; a `challenge.input` ledger entry records frames, keyframes and method, never the answer. Dragging and clicking only happen inside widgets that are plainly challenges.
- **Chinese through the OCR worker on Windows.** The worker's stdin/stdout are UTF-8, so Chinese prompts and answers are no longer garbled by the console code page.
- **Logins survive restarts.** Chromium keeps session cookies only in memory, so closing Waymark used to sign every site out. Session cookies are now saved to `waymark-session-cookies.json` in the profile on every change and restored on startup, like a normal browser's "continue where you left off"; persistent cookies are flushed to disk right away, so a killed process loses nothing either. Snapshots older than 30 days are not restored. Turn it off with `browser.persistSessionCookies: false`.
- **Google sign-in works.** Pages driven over DevTools reported `navigator.webdriver = true`, and Google sign-in rejected the browser after the email step ("This browser or app may not be secure", #2). Waymark now starts Chromium with `--disable-blink-features=AutomationControlled`, so pages report `false` like a normal browser and the sign-in continues to the password step. The User-Agent stays as it is: a plain Chrome User-Agent without Chrome's own client hints is rejected outright.
- **Carry logins over.** New `cookies` MCP tool and `waymark cookies export|import` command: export to JSON, import a JSON array (CDP, Playwright or Electron cookie objects), or pull straight from another Chromium-based browser with `--from-cdp http://127.0.0.1:9222`, optionally only for `--domain`. The ledger records counts and domains, never values. Sites that bind a session to the original browser may still sign the imported session out.

## v0.5.0 — action pacing and idle behaviour

- **Pacing slot.** Before each agent step, a pacing model decides how long a person would need before acting: reaction time per kind of step, reading time for what the agent was just shown, a little hesitation before submit-like buttons, and a pause between the fields of one `fill`. The default `action.pacing.human` subtracts the time the agent already spent, so a slow LLM is never slowed further and a fast one acts at a human pace. Each ledger entry records `pacedMs`. `action.pacing.off` keeps the old behaviour; tune with `browser.pacing`, or bring your own model as a module or process.
- **Idle slot.** The ambient pointer is now a slot that decides what happens while the agent thinks. The default `idle.adaptive` looks at what just appeared, follows text as if reading, rests, clicks empty page, scrolls a little and back, and now and then opens a link for a few seconds. `idle.drift` is the 0.4 hover-only behaviour. The **Ambient pointer** switch still turns it on and off.
- **The agent always finds the page it left.** Idle behaviour stops the moment the agent calls, and whatever it did is undone first: scrolls are scrolled back, a visited link is left via Back, from the back/forward cache with fields and refs intact or with refs stamped again on a rebuilt page. An origin whose page cannot be brought back is never visited from again that session. `wait` counts as an agent call.
- **Where idle behaviour holds back.** It never leaves checkout, sign-in, application, appointment or payment pages, pages showing the result of a submission, pages the agent is waiting on, or pages with unsaved input, sensitive fields, an open popup or a focused field, and never follows sign-out, delete, pay, submit or download links. Add your own sites with `browser.ambientMouse.protectedSites`.
- **Ledger.** Idle activity is recorded as `mouse.ambient`, `idle.click`, `idle.scroll` and `idle.visit`, with the steps taken, whether the agent interrupted them and how the page was restored, and is kept out of the agent's activity counts. Ledger status gains `warning`.
- **Benchmark.** On the AgentShield forms with the same model, no 0.5.0 session falls outside the human range on key timing, pointer movement or reaction time (0.4.0: one), and the dynamic form's median reaction is 6.6 s instead of 8.1 s. The paper's detector scores 0.00 and 0.13 (0.4.0: 0.00 and 0.05). See [docs/benchmark-agentshield.md](docs/benchmark-agentshield.md).
- **Examples.** [`pacing-fixed.mjs`](examples/plugins/pacing-fixed.mjs) and [`idle-reader.mjs`](examples/plugins/idle-reader.mjs). Contracts are in [docs/plugins.md](docs/plugins.md).

## v0.4.0 — human-paced input and the AgentShield benchmark

- **Keyboard slot.** Typing is a capability slot like the pointer. The new default `action.keyboard.human` holds each key for a human-like time (median 105 ms), varies the gap between keys, pauses at word breaks, and now and then mistypes a neighbouring key and corrects it. Text such as Chinese goes through the input method. `action.keyboard.fast` keeps the old behaviour, and plugins can fill the slot. Tune timing with `browser.typing`.
- **`select` and `type` actions.** `act` can pick an option by its label in a native `<select>` or a custom combobox, and type at the caret or into a ref. `fill` now handles each control by type: text is typed, selects are chosen, checkboxes and radios toggled, date-like inputs set. Locating an element times out after 5 s (`browser.actionTimeoutMs`) instead of 30 s, with an error that says what to do next. `press` rejects text and points to `type`.
- **Actions report what changed.** Every `act` result lists the elements that appeared (with refs), disappeared or changed state, or the full snapshot after a navigation, so agents need far fewer snapshot round trips. Refs stay stable while their element exists; navigation invalidates them.
- **Richer snapshots.** Labels (from `<label>` and `aria-labelledby`), selected option and available options of selects, checked state, and filled or empty for inputs. Values are never included.
- **Only what a person can see.** Snapshots leave out elements that are transparent, clipped away by an `overflow: hidden` ancestor or zero-size, including hidden honeypot fields. Waiting for a page to settle now also waits for CSS animations to finish.
- **Pages stay visible.** A covered, minimized or locked window no longer demotes its pages to hidden. Before, such pages reported `visibilityState=hidden`, stopped receiving pointer movement and dropped keystrokes.
- **Ambient pointer follows the agent and keeps going.** It moves on the tab the agent last operated, not the most recently opened tab. A movement that gets no answer from the page is abandoned after 8 s instead of stopping ambient movement for the rest of the session, and each ledger entry records the page's visibility state.
- **CLI.** `waymark select PAGE REF OPTION` and `waymark type PAGE TEXT [--ref REF]`.
- **AgentShield benchmark.** Same model, same forms, same detector: browser-use against Waymark on the IEEE S&P 2027 AgentShield behavioural detector. See [docs/benchmark-agentshield.md](docs/benchmark-agentshield.md) and `benchmarks/agentshield/`.

## v0.3.0 — multilingual interface

- English is the default interface language. Added Simplified Chinese, Japanese, Korean, Spanish, French, German and Portuguese.
- Language selection in Settings, the start page and the audit page is saved locally and shared across app surfaces, including native context menus.
- Localized navigation, status messages, activity descriptions, challenge handling, dates and audit controls. Website content, user input and raw records stay unchanged; CLI and MCP identifiers remain in English.
- The English README uses new screenshots captured from the running app and bundled local demos. Chinese screenshots are retained in the Chinese README.
- Added eight-language switching, restart-persistence, responsive audit-page and translation-completeness tests.

## v0.2.0 — first public release

- Closing the active tab selects a remaining tab for automation and ambient pointer input.
- The CLI installer refuses to replace unrelated non-empty directories or Git checkouts.
- **Waymark** is the new name of the project, previously an internal prototype called Agent Browser. `AGENT_BROWSER_*` environment variables are still honoured.
- **Desktop shell rebuilt.** Chrome-style tabs (drag to reorder, middle-click close, context menu), back/forward/reload/home, omnibox with search, page context menu and keyboard shortcuts.
- **Fixed the dead toolbar.** The sandboxed preload is now CommonJS, and the shell no longer uses inline handlers that CSP blocks.
- **AI side panel.** Live activity timeline in plain language with snapshot drill-down, CAPTCHA jobs (local OCR → AI → you), and settings.
- **Pause AI.** A user control lease: while paused, every agent read, write and tab operation is refused.
- **Capability slots and plugins.** Pointer movement, CAPTCHA/OCR and clipboard can each be replaced by a JS module or an external process (any language). Includes example minimum-jerk and WindMouse pointer models and an OCR solver. Providers can be switched at runtime, and the ledger records which one ran.
- **New pages.** A start page at `/home`, and a searchable, filterable audit ledger at `/audit`.
- **`waymark-browser` on PyPI.** Zero-dependency CLI: `setup`, `start`, `stop`, `doctor`, page actions, `audit`, `pause` / `resume`, and a stdio MCP bridge (`waymark mcp`).
- **Security.** Cockpit write APIs refuse cross-origin and non-JSON requests, and local cockpit pages are never treated as CAPTCHA challenges.
- **Bug fix.** Element names in snapshots no longer lose every letter "s" (an unescaped `\s` inside a page script).
- Runs on Windows, macOS and Linux. Pages fill the window instead of a fixed 1280×800 viewport, and minimizing no longer collapses the automation viewport.
- The audit log keeps recent events in memory, so the cockpit no longer re-reads the whole ledger on every poll.
