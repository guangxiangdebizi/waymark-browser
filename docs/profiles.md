# Profiles: several accounts side by side

[简体中文](profiles.zh-CN.md)

For a visitor, use `waymark profiles --create reader --anonymous` (MCP `profiles` create
or POST /api/profiles: `anonymous: true`). With a public list configured,
`waymark call network action=assign profile=reader node=public` also creates a visitor
if the name is new. It never converts an account or reuses a directory with old data.

A profile is browser storage of its own: cookies, local storage, IndexedDB, cache, and Waymark's copy of the session cookies. Every tab belongs to one profile for its whole life. Two tabs of the same site in two profiles are two separate sign-ins, open at the same time. Signing in to account B in one tab no longer signs account A out of another, and there is no need to sign out and in again to switch accounts.

The `default` profile still uses `browser.userDataDir`. Keep that directory when upgrading so the browser can reuse its cookies. Review [what Waymark stores](local-data.md) before sharing access.

## Server browser lifetime and storage

Set `browser.openHomeOnStartup` to `false` to start the listener without opening a default browser.
Listing profiles does not start browsers to measure egress. An idle profile may therefore have no observation.
The reported `dir` is the profile folder. Edge and Chrome store their browser data in `engine-edge` and
`engine-chrome` under it. A named profile uses its explicit `userDataDir`, then `browser.profilesRoot/<name>`,
then `browser.userDataDir/profiles/<name>`. If only the old nested `profilesRoot/profiles/<name>` exists,
Waymark continues using that folder to preserve signed-in sessions.

On an unsharded instance, run `waymark profiles --park NAME` to release a named profile's browser.
The MCP action is `profiles {"action":"park","profile":"NAME"}`; the HTTP route is `POST /api/profiles/NAME/park`.
Finish active work first. Parking keeps eligible tab IDs, addresses and cookies, not in-page state.
It is refused while a page holds unsaved input, is on screen or belongs to another working task; the error names the reason.
`POST /api/profiles/NAME/park` with `{"force": true}` parks in those cases too, but never during a running call or while a person has the profile.
Under memory pressure Waymark parks idle profiles itself: see [memory.md](memory.md#memory-pressure-across-profiles).
Using a parked tab starts its browser again and loads its address. Desktop shell tabs stay open.

Set `browser.hygiene.externalBrowserIdleMs` to keep a still-connected external browser after the last tab closes
(default 0: close immediately). `browser.hygiene.maxConcurrentExternalBrowsers` caps external engines per process
(default 0: no cap). At capacity, a browser without tabs closes first. If all are in use, the call waits for the next free
one: first come, first served, for `browser.hygiene.externalBrowserWaitMs` (default 45000; 0 does not wait) or, when the
call has a `deadlineMs`, until shortly before it. A call that is cancelled leaves the line, and nothing opens for it later.
Live tabs are never closed for this. At the end of the wait the answer is `ENGINE_BUSY` with `reason: "external_browser_slots"`,
`retryAfterMs` and `holders`: which profiles have the browsers, since when, and what they are doing. A task that keeps
tabs in more profiles than the cap allows waits for itself: close the tab of one profile before you open the next.

An external browser that hangs is ended and starts again with the next tab. Every running one is asked every 10 seconds
whether it is there. If nothing comes for `browser.hygiene.browserSilentMs` (default 20000; 0 never ends one), or three
times as long while the computer is short of time or memory, its process is ended. A call that was waiting for a tab gets
one of the new browser. The old tabs are closed with that reason, `browser.unresponsive` is in the ledger, and
`GET /api/health` lists a browser that owes an answer under `unresponsive`. As after a crash, the
new browser gets the cookies the old one held, those that end with the session included: Waymark looks at them every ten
seconds, in memory only and not for an anonymous profile. Unsent input is lost. A single page that hangs does not end its
browser: close the tab.

## Making profiles

A name is all a profile needs:

```sh
waymark profiles --create shop-a                 # or: profiles {"action": "create", "profile": "shop-a"}; POST /api/profiles {"name": "shop-a"}
waymark profiles --create shop-b --template eu-shop --group Stores
waymark profiles --duplicate shop-a --to shop-c  # settings and group; not sign-ins, site data, folder or device
```

The console's **Accounts** page does the same (**New account**; **Copy account** and **Group** in the menu of an open account). Every way ends in the settings file below, so a profile made with a command reads the same as one written by hand.

**Groups** sort the list: `waymark profiles --set-group shop-a Stores`, `--groups` to list them; `{"action": "groups", "group": "Stores", "to": "Shops"}` renames one and `"to": ""` removes it (its profiles stay, in no group). **Templates** keep what a profile is set to, to make others from: `waymark profiles --save-template eu-shop shop-a`, `--templates`, `--remove-template eu-shop`. A template and a copy leave out what belongs to the profile itself: its folder (`userDataDir`) and its device `seed`, so the new profile draws a device of its own.

## What is remembered about a profile

An agent, or you, can note what the next one should not have to find out: which workspace to open, what to leave alone, the steps that worked. MCP `profiles`:

```json
{ "action": "remember", "profile": "work", "memory": {
    "facts": { "workspace": "Reports are in Acme EU" }, "sopPlaybook": "1. Open /reports ...", "expectedRevision": 4 } }
```

- `notes` (4,000 characters), `sopPlaybook` (8,000), up to 25 `facts` (500 each) and `lastUrl`. `{"action": "memory"}` reads them with their `revision`, `null` forgets one thing, `{"action": "forget"}` all of it. In the console: **Accounts & proxies → ⋯ → Memory**.
- Facts written at the same time all stay. `notes` and `sopPlaybook` are replaced only by who has seen the current text: without `expectedRevision`, or with an old one, the answer is `CONFLICT` with that text, and nothing is written.
- Passwords, keys, cookies, card numbers and one-time codes are refused, also any six digits that stand alone. Write `SH600519` or `100,000` if you mean one of those. Codes in `lastUrl` are masked.
- It is kept in plain text in the profile's folder (`waymark-memory.json`), so no other profile sees it, and a token limited to other profiles is refused.
- Nobody gets it unasked: the list of profiles says only that there is something, and how many facts.

## Declaring profiles

Add them to the settings file (`APP/data/electron-settings.json` for the desktop app, the file `settingsFile` names otherwise):

```json
{
  "profiles": {
    "xhs-a": { "label": "XHS A" },
    "xhs-b": { "label": "XHS B", "color": "#2f9e44", "proxy": "http://127.0.0.1:7891" }
  }
}
```

| Key | Meaning |
|---|---|
| name (the key) | 1-32 lowercase letters, digits, `-` or `_`. `default` is taken. |
| `label` | Shown on the profile's tabs; the name when left out. |
| `color` | Colour of the tab marker (`#rgb` or `#rrggbb`); one is picked when left out. |
| `userDataDir` | Where the profile's data lives; `APP/data/electron-profile/profiles/<name>` when left out. |
| `proxy` | Every address of this profile goes through this proxy: `direct`, `http://host:port`, `https://host:port`, `socks5://host:port`, `socks4://host:port`; `http://user:password@host:port` for a proxy that asks for a user name. See [proxy.md](proxy.md). |
| `directHosts` | Hosts that go around this profile's proxy, whatever it is, and see this computer's own address: `["git.example.com", "*.corp.example.com", "10.0.0.0/8"]`. See [proxy.md](proxy.md#hosts-that-go-around-the-proxy). |
| `device` | The device its Persona presents (card, screen, cores, memory) and when it changes. See [Choosing the device](#choosing-the-device-and-when-it-changes). |
| `persona` | `auto` (default), `on` or `off`: whether sites see the profile's own device (its Persona) or this machine. See [Identity](#identity-persona-or-host). |
| `geo` | `auto` (default), `host`, `domestic`, `international` or any ISO 3166-1 alpha-2 country code (`US`, `JP`, `RU`, `BR` …; `ZZ` or `XK` is refused): the time zone and languages of the Persona. |
| `languages` | `navigator.languages` and `Accept-Language`, most wanted first, e.g. `["zh-CN", "zh", "ja-JP"]`; the first is also the locale. The time zone still follows `geo`. Left out: the languages of the place `geo` gives. |

After adding [managed subscriptions](proxy.md#the-proxy-pool), use `pool:auto` for a persistent automatic assignment or `pool:<node name>` for a specific node.

`browser.persona` and `browser.geo` set the same for `default`, and are what a declared profile uses when it names neither.

Restart Waymark after editing the file manually. A mistake (an invalid name, a proxy address that does not parse) stops Waymark at startup with a message naming the setting, rather than letting it run with traffic going the wrong way.

## Live updates

`waymark profiles --configure work --proxy direct --geo CN` creates or updates a named profile. Equivalent: MCP `profiles` with `{"action":"configure","profile":"work","proxy":"direct","geo":"CN"}` or `PATCH /api/profiles/work` with `{"proxy":"direct","geo":"CN"}`. The settings file retains the result. You can also change `label`, `color` and the `typing` tier.

**Which file is read and which is written.** The desktop app with the default `settingsFile` reads two files at startup: `data/settings.json` first (the fallback, shared with older setups) and `data/electron-settings.json` second. `profiles` merge by name: a name in the second file replaces the first file's entry whole, and names only in the first file stay available. Changes always go to the configured `settingsFile` (`data/electron-settings.json`, created on the first change), never to the fallback, so editing a name in the fallback alone has no effect while the desktop file also has it. A custom `settingsFile`, and the Chromium server, read and write that one file. `waymark profiles` ends with the file `--configure` writes, the files read in order and each shadowed name (MCP `profiles`: `settings.writeTarget`, `settings.layers`, `settings.shadowed`; names and paths only, never values), and `--configure` answers with `settingsFile`.

`--engine`, `--persona` and `--languages` (`zh-CN,zh,ja-JP`) work the same way; an empty value (`--persona ""`) goes back to the shared setting. A profile on a managed pool can change everything but its pool route without a restart.

**Editing the file while Waymark runs.** Changes under `profiles` are read before each listing, each opened tab and each `--configure`, without a restart. A profile with open tabs keeps running as it is: `profiles` shows `settingsPending` (what changed, and the time zone and locale it leads to), and the change applies once its tabs are closed. A managed-pool route and another `userDataDir` need a restart, and so does every setting outside `profiles`. A file that cannot be read or holds a mistake changes nothing; `settings.reloadError` names the mistake.

Save work first. Changing the route or region closes that profile's live tabs and releases its engine; other profiles keep running. Finish active tasks and close human-controlled tabs first. Invalid settings are rejected before teardown. A later I/O failure can leave the tabs closed. Use the settings file and restart for credentials, pools, shards, the default profile or engine selection.

On restart, saved agent tabs keep their IDs without loading the sites. The first use resolves the current engine rule. For a stored browser version more than one major release away from the running version, check `identity.versionJump` in the JSON profile health report. The diagnostic compares versions; it cannot predict whether a site will require sign-in again.

## Using them

| | MCP | CLI |
|---|---|---|
| List profiles, their tabs and how they reach the network | `profiles` | `waymark profiles` |
| Open a tab in a profile | `tabs {"action": "new", "url": ..., "profile": "xhs-a"}` | `waymark open URL --profile xhs-a` |
| Open an address as a profile | `navigate {"url": ..., "profile": "xhs-a"}` | `waymark goto URL --profile xhs-a` |
| Only one profile's tabs | `tabs {"action": "list", "profile": "xhs-a"}` | `waymark tabs --profile xhs-a` |
| A profile's cookies | `cookies {"action": "export", "profile": "xhs-a"}` | `waymark cookies export --profile xhs-a` |
| A profile's sign-ins | `auth_status {"profile": "xhs-a"}` | `waymark auth --profile xhs-a` |

- `navigate` with `profile` uses the session's current tab when it is in that profile, and otherwise opens a new tab in it (the result's `note` says so). A tab given by `page` must already be in that profile: a tab never changes profile, and the call fails with `USAGE` instead.
- Tabs of a named profile list it as `profile` in `tabs`; tabs of `default` do not carry the field, as before.
- Everything a tab opens stays in its profile: a `target=_blank` link, `window.open`, and "open link in new tab", "open image in new tab", "duplicate tab" and the selection search in the window's menus. The new-tab button and Ctrl+T open a `default` tab. The button says so while the tab in front belongs to another profile, and the arrow beside it opens one in that profile.
- **All tabs** in the window (Ctrl+Shift+A) names the profile of every tab once there is more than one. Type its label or its name to find its tabs, or choose it beside the search.
- `download` uses the cookies and the network of the tab's profile. `auth_status` checks one profile per call (default when left out); with profiles declared its result has `profile` and the list of `profiles`.
- In the window every tab of a named profile has a stripe in the profile's colour and its label in front of the title.
- `waymark profiles` lists the two observed public exit IPs for each profile. The side panel shows the same check for the current tab's profile. It flags a mismatch and tells you when a system TUN can affect direct routes.
- The ledger marks every step taken in a named profile's tab with `"profile": "<name>"`.
- A Playwright script or another DevTools program can work in a profile, signed in as it is: [external-programs.md](external-programs.md).

## What a profile separates, and what it does not

Separated: cookies, local storage, IndexedDB, cache, service workers, permissions granted to sites, and the network exit when the profile (or a rule) has a proxy. Behind a proxy, WebRTC is kept to the proxied path (`disable_non_proxied_udp`), so a page cannot learn the machine's own address through it. An external Chrome, Edge or Chromium behind a proxy also looks up no site name on this machine (`--host-resolver-rules`): the proxy gets the name. Exceptions are loopback, the proxy itself, what PAC rules send direct, and SOCKS4 proxies, which take only addresses. Firefox and Camoufox behind a proxy have WebRTC and prefetched lookups off; a direct profile keeps both. The tabs of Waymark's own window have the same rule for names, each account its own ([proxy.md](proxy.md#what-the-rule-does-not-cover) says when it has to wait for the next start).

Separated as well: the device a site sees, when the profile presents its Persona (below).

## What sites may use of this computer

A site in a tab of the desktop window that wants the camera, the microphone, your location, notifications, what is on the clipboard, MIDI devices, all displays, whether you are at the computer, devices on the local network, or to change a file you opened for it asks you first, with a question on its tab. You are asked once for each site and each of these, in the name of the page in the tab, and the answer stays in the profile. The console has the answers in the account's pane under **Site permissions**; **Ask next time** takes one back.

- Your own tab keeps the question until you look at it. The tab of an agent is asked about only while somebody can see it, and no longer than a confirmation waits (`safety.confirmTimeoutMs`, 90 s). After that, and in a tab behind another one or without a window, the site gets a no. That no is not kept, and the ledger has it (`site.permission`).
- No tool, command or request gives the answer; it is only pressed on the tab.
- What Chrome gives without a question needs none here either: copying after a press, fullscreen, keeping the screen awake, protected video.
- The engine can tell a site only yes or no where Chrome says "ask", so `navigator.permissions.query` says `granted` until you have answered. The names of cameras and microphones stay hidden until then. The list of the computer's fonts (`queryLocalFonts`) is never given.
- A profile that runs in Chrome, Edge or another browser of its own has that browser's questions and settings.

## Identity: Persona or host

Each profile presents one of two identities, on every engine it runs on (the desktop app's own tabs, `chrome`/`edge`, `camoufox`/`firefox`):

- **Persona**: a device of its own, kept in `persona.json` in the profile's folder: operating system, platform, user agent and UA client hints (brands, full version list, platform), CPU cores, screen size and `devicePixelRatio`, graphics card, time zone and languages. Sites see it in the top page, in every iframe (cross-site ones included), in the workers its pages start, in pages opened with `window.open` or a `target=_blank` link, and in the request headers (`User-Agent`, `Accept-Language`, `Sec-CH-UA`, `Sec-CH-UA-Platform`). It is in place before the first document of a tab loads. Its Chrome version is the engine's own: the desktop app's Chromium (`process.versions.chrome`), or the version Chrome or Edge reports when it starts.
- **Host**: this machine as it is: its own operating system, screen, time zone and languages. In the desktop app the user agent and the client hints read as Google Chrome of the same version, with no `Electron` or `waymark-browser` in them.

How the Persona is applied:

- **By the engine, not by script.** User agent, client hints, languages, time zone, cores, screen and `devicePixelRatio` go through Chrome's own DevTools controls, so pages, frames, dedicated, shared and service workers and request headers agree, and a page finds no replaced getter. The one value Chrome has no control for is the card WebGL names. A new Persona therefore shows this computer's own card and nothing is replaced in the page; for another card `getParameter` is wrapped, which sites can find (see below). A phone, or a persona of another system, also has `navigator.platform` wrapped: Chrome's control for it lets go for a moment whenever a DevTools session of the tab ends.
- **Two things belong to the browser and not to a page:** the script of a service worker, which it fetches before the worker exists, and the User-Agent shared and service workers read. They come from start options. The languages depend on where the profile leaves, which only the running browser can ask, so a profile whose place changed starts its browser twice, before any site is opened.
- **Time zone, language and mouse belong to the browser as well**, and without a window the screen, for accounts made since 0.45 in Chrome, Edge and Chromium. DevTools can say something only in a tab that has a session: a page that was leaving, a tab whose Waymark had crashed or was being updated named this computer. Now the browser is told before it runs, and every process it makes says the same, also with nobody connected.
  - **Time zone.** Chrome has no switch for it. On Windows it asks the system and looks the answer up in a table of ICU, and `ICU_TIMEZONE_FILES_DIR` names a folder with a table of ours in which every answer is the account's zone (`src/browser/persona/zoneTable.ts`); elsewhere it reads `TZ`. A new process hears of the zone some milliseconds after it began, so DevTools goes on saying it over that.
  - **Language.** `--lang` (on Linux `LANGUAGE`) sets the locale of dates and numbers and the language of the browser's own texts. A page can read some of these, `validationMessage` for one, and DevTools cannot change them. So the menus of the account's window are in the account's language, too; `languages` in the profile's settings changes that. Where Chrome has no texts in the language, they are English. The locale is one that Chrome comes in, `ja` in Japan and `es-419` in Mexico, as no Chrome says `ja-JP` there; every engine of such an account says it.
  - **Screen.** A browser without a window (`browser.headless`) has one of 800 x 600 of its own. `--screen-info` gives it the account's, with its scale. `availHeight` is the same as `height`, as in a window: Chrome leaves out a bar at the edge while it takes a screenshot, and a page would see it go and come back. A browser with a window has the computer's screen, for which Chrome has no such option, and DevTools goes on saying the account's.
  - **Mouse.** A computer that nobody sits at, such as a server or a remote session without its viewer, has none, and `(pointer: fine)` and `(hover: hover)` said so to every site. The browser is told that there is a mouse and no touch screen, or the touch screen of a phone (`--blink-settings`, `--touch-events`). A touch screen this computer has can still be used in the account's window; pages get it as mouse and pointer events.
  - After each start Waymark asks the browser what it says by itself. Where that is not the account's value, DevTools says it as before.
  - **An account made before** keeps the locale its sites know (`ja-JP`) and starts as before. `tests/born_right_e2e.ts` opens tabs, frames and workers with and without a Waymark connected.
- **The card is this computer's own**, read at the first start. The new accounts of one computer therefore name the same card, as its own browser does; screen, cores, time zone and languages differ. `device.gpu` gives an account another card, with [what that costs](#choosing-the-device-and-when-it-changes).
- **An account keeps the card it was given.** Until 0.37 a new Persona got another card of this machine's architecture (WebGPU tells the architecture and cannot be changed: a machine with an RTX 5060 gave RTX 5050 to 5090). Those accounts go on with it. Only where the engine cannot show it, because the folder was moved to another machine or the session has no graphics driver, does the machine's own stand in, for as long as that is so. `gpuBasis` in the profile summary says `host` (the computer's own), `family` (another one, given to the account), `set` (named in `device.gpu`), `unsettled` (not started yet) or `kept` (an existing device).
- **Left as it is on this machine:** memory (`navigator.deviceMemory`), fonts, canvas and audio output, HDR and colour gamut, and the touch points of an account made before 0.45. Firefox and Camoufox get the Persona by script.
- A profile made before this keeps the card its sites know (`kept`), also where WebGPU contradicts it. `profiles --retire NAME` gives it a new device and signs it out.
- **The version of the system is this computer's own**, for accounts made since 0.44, as Chrome names it (`Sec-CH-UA-Platform-Version`: 19.0.0 for Windows 11 24H2). It moves on when you update the system, as in every browser. In a window of Chrome nothing is then left to override, so the browser says its user agent and client hints itself, and the requests for the scripts of workers have their headers in Chrome's own order. Without a window, in Chromium and in the desktop app's own tabs the Persona still says them, because the browser there names itself or no `Google Chrome`. Without a window and in Chromium `User-Agent` then comes earlier in the request for the script of a dedicated or shared worker; the desktop app puts its headers in order itself (below). The new accounts of one computer name the same version. **An account made before keeps the version its sites know** (15.0.0 for Windows 11), also after an update or a restored backup.
- On Edge a new Persona presents Edge, because shared workers and their requests say so in any case.
- **Pictures do not disturb it.** One DevTools session holds a tab's identity and takes every picture of it, so the ledger keeps its evidence and the page keeps its screen. Only a `fullPage` picture of a long page is noticeable, as a `resize`; while something the last action opened (a menu, a dialog) is on show, it takes the part in view instead and says so.
- The profile's window really has the Persona's `devicePixelRatio` (`--force-device-scale-factor`), so it may look larger or smaller than your other windows. Emulated, the value would come out as 1.4999999330593994 on some displays, and wheel events would be shorter than the distance scrolled. The desktop app's own tabs still emulate it.

`waymark doctor fingerprint --profile NAME` samples a local test page in the profile's real browser. It checks `natives`, `gpu_agreement`, `request_parity`, `window_fits_screen` and the parity of frames and of dedicated, shared and service workers.

A pass describes the samples, not the whole navigation. Under **Explicitly Not Verified**, `navigation_continuity` is the moment a page leaves for another site: Chrome takes the overrides away some 15 ms before the page is gone. `pagehide`, `visibilitychange` and `unload`, where sites send their last report, still get the persona (from a script that acts only then); a timer that fires in between may see the machine's cores and screen, and its time zone and locale for an account made before 0.44. A page that Back brings out of the cache has the persona. `popup_first_request` is the first request of a pop-up: open-source Chromium sends it without the Google Chrome brand, Chrome and Edge send their own. In JSON, see `notVerifiedReasons`; these gaps do not count as tests run.

### Requests of the desktop app's own tabs

The engine of the desktop app sends its headers in another order than Chrome and leaves client hints to the program around it. Since 0.44 Waymark arranges them (`src/app/requestHeaders.ts`): documents, frames, pictures, scripts, `fetch`, forms, event streams, WebSockets and all kinds of worker have the names and the order of Chrome on the same computer, workers and WebSockets send no client hints, and a site that asks for hints about the browser with `Accept-CH` gets them from its next request on, until Waymark ends. This holds for every account. The values are the ones the account had before; pages could read them all along. `tests/worker_headers_e2e.ts` compares a tab with the Chrome of the computer.

What still differs there:

- `Critical-CH`. Chrome asks for the page a second time when a hint was missing that the site calls critical. Here the hints come with the next request.
- Hints that are not about the browser (memory, width of the window, speed of the network, dark mode) do not go to a site that asks for them, and neither do those that a site passes on to other sites (`Permissions-Policy`, `Delegate-CH`).
- The request for a link with `download`, which the engine makes past Waymark: its headers stay in the engine's order.
- A header of a script's own (`x-csrf` and the like), and those of a prefetch and a `ping`, can stand one or two places from where Chrome has them, but only in requests to a site that has asked for further hints.

As a page leaves for another site, its last report has the account's time zone, languages, cores and browser name, in its text and its headers. In Chrome and Edge the text has them as well. Of an account made before 0.44 the headers of that one report can name this computer's version of Windows, if the site has asked for it: no DevTools session is left by then that could say another.

### Tabs that a page opens

A tab that a page opens and can still reach (`window.open`, `target=_blank` with `rel=opener`) begins in the process of that page, and Chrome lets one page of a process say the locale. Until 0.43 the first page kept it: when the new tab went on to another site, its first scripts and its workers saw the computer's locale in `Intl` and in dates, in all of 25 tries in a bare Chrome and a bare Edge. The page in use holds it now (`src/browser/persona/localeHolder.ts`): the new tab before its first address, and later the one that is pressed in or sent to an address. `tests/popup_language_electron_e2e.ts` compares the first script, the first worker and the page that opened the tab, in the window, Chrome and Edge.

In Chrome, Edge and Chromium an account made since 0.45 needs none of this: its browser has that locale from the start, in every page. For the others, and in the desktop app's own tabs, the browser does not let us reach these:

- **The page that opened the tab is without the locale for a moment** when the new tab leaves its process for another site: 3 to 4 ms in the middle case, 38 ms at the longest, in 72 of 75 such tabs. A script of that page that reads the locale just then sees the computer's. Time zone, `navigator.languages` and requests are not affected, nor is a new tab of the same site.
- **A page that nobody used last** and that goes to another site by itself, while the tab it opened stays, gets the locale back as its new document arrives. That was before its first script in all of 30 tries, and nothing guarantees it. The same holds in a window of Chrome or Edge for what you press there with your own hands, which Waymark does not see.
- **In Edge, a new tab of the same site** has `navigator.languages` of `en-US` for its first 2 to 5 ms. An ordinary Edge with Japanese set in its settings does the same, so Waymark leaves it.

**Looking is no press.** `navigator.userActivation` and `Sec-Fetch-User` say whether somebody has pressed something in a page. Until 0.43 every look of Waymark at a page counted as a press, some 300 ms after it had loaded. Now only a press counts, whether yours or an AI's, and a script given to `evaluate` that presses something itself ([page-scripts.md](page-scripts.md#presses)). So a page that nobody has pressed in cannot open windows, play sound or ask before it is left, as in any Chrome.

### Choosing the device, and when it changes

Without a setting a profile draws one device around this computer's card and keeps it. `device` in a profile's settings chooses instead:

```json
{ "profiles": { "crawl-1": {
  "cookies": { "anonymous": true }, "proxy": "pool:auto",
  "device": { "gpu": ["RTX 5070", "RTX 5080"], "screen": ["1920x1080", "1536x864@1.25"], "cores": [12, 16], "change": "exit" }
} } }
```

| Key | Values |
|---|---|
| `form`, `model`, `orientation`, `input` | `phone` with `Pixel 7` or `Pixel 5`: the profile is that phone and takes none of the four values below. Only for a new anonymous profile. See [Phone profiles](input-port.md#phone-profiles). |
| `gpu` | `auto` (default): this computer's own card, or the one the account was given before. `host`: its own in any case. `random`: another card of the same architecture, drawn once and kept, also when the setting is taken away again; where there is none (on Linux, or an architecture Waymark does not know) its own. A card (`RTX 5070`, `UHD Graphics 630`), its device id (`0x2F04`), an architecture (`blackwell`), or a list: only cards of this machine's architecture are used; if none is, the start is refused and the message lists the ones that fit. Windows only. |
| `screen` | `auto`, or CSS size and DPR: `1920x1080`, `1536x864@1.25` |
| `cores` | `auto`, or 2 to 128 |
| `memory` | `host`, or 2, 4, 8, 16, 32. Replaces one browser function, because Chrome has no control for it. |
| `change` | `never` (default); `exit`: the pool node, the proxy or the address behind it is another one; `start`: every start of the browser; or an interval such as `30m`, `6h`, `2d` |
| `seed` | The same seed, profile name and settings give the same devices in the same order, on another machine too as far as it has a card of the same architecture |
| `keepSiteData` | `true` keeps cookies and site storage when the device changes. Without it the new device starts empty, or the old cookies would tie the two together. |
| `unchecked` | `true` presents what is set even where surfaces contradict one another (experiments) |
| `apply` | `engine` (default), or `script`, the older script-based method for experiments |

- **Every card but the computer's own can be found out.** Chrome has no control for the name, so a script in each page answers for `getParameter`, and a site that looks for replaced functions sees that somebody has changed it (three common checks do; on our test range 6 of 6 visits, with the own card none). It does not see which card there really is. The own card costs something else: accounts of one computer name the same one, which says little when many people have it. Take `random` or a list when the accounts must not share a card and the sites do not check their functions. A [kernel that names the card itself](#engines-and-a-patched-kernel) needs no script.
- Every value except the last five may be a list; one entry is drawn for each device. The next device of a `change` never looks like the last one where the settings leave a choice; its card stays unless `gpu` says otherwise.
- `change` is refused for a profile that is not anonymous. **An account that signed in keeps its device.** Setting `gpu`, `screen`, `cores` or `memory` for one by hand is possible and lies over the drawn device: remove the setting and the old one is back. Only the card that `gpu: "random"` draws is the account's own from then on.
- A device never changes while its browser runs. When a change is due, the profile starts again as soon as it is idle, at the latest with its next navigation, and keeps its tabs. A rotating gateway's new address is seen at the next start, before any site is opened; that needs `network.checkEgress`.
- Changing works on Chrome, Edge and Chromium. The desktop app's own tabs take the fixed values.
- The ledger's `persona.applied` has `device` with everything shown: card, screen, cores, memory, `generation`, `seed`, why it `changed`, and the exit: its route, and the short `id` that `sharedExit` has for it. `profiles` shows it for a profile that has run. The address of the exit is in neither; `persona.json` keeps a salted hash of it, to tell whether the next one is another.

Command line: `waymark profiles --configure crawl-1 --device "gpu=RTX 5070,RTX 5080; screen=1536x864@1.25; cores=12,16; change=exit"`; `--device ""` removes it. MCP: `profiles` with `action: "configure"` and `device` as an object.

For an ablation, one profile per arm:

| Arm | Settings |
|---|---|
| Persona off | `"persona": "off"` |
| By script, contradicting | `"device": {"apply": "script", "gpu": "RTX 4070", "unchecked": true, "seed": "s"}` with a card of another architecture |
| Complete, this computer's card | `"device": {"seed": "s"}` |
| Complete, another card by script (the default until 0.37) | `"device": {"gpu": "random", "seed": "s"}` |
| Complete, one factor varied | `"device": {"gpu": "RTX 5070", "screen": "1920x1080", "cores": [8, 12, 16], "change": "start", "seed": "s"}` on an anonymous profile |

The script arm applies today's values the old way; to measure an old release itself, run that release.

### Persona or host

`persona: "auto"` decides once, the first time the profile starts, and keeps the decision in `persona-mode.json` in the profile's folder (`{"mode", "decidedAt", "reason", "version"}`, and `ownSystem` below):

| Profile folder at the first start | Identity | `reason` |
|---|---|---|
| New, or never used to browse | Persona | `fresh-profile` |
| Already used to browse in the desktop app's own tabs (cookies, local storage, IndexedDB, cache or service workers in it) | Host | `legacy-identity` |
| Already used to browse on `chrome`, `edge`, `chromium`, `camoufox` or `firefox` (browsing data in its `engine-<name>` folder) | Persona | `legacy-persona` |

Before 0.17 the desktop app's own tabs showed this machine and every other engine showed the Persona. A profile keeps what its accounts signed in under, so they do not see their device change. A profile used on both keeps the identity of the engine it is set to (`engine`, else `browser.engine`): the Persona for `chrome`, `edge`, `chromium`, `camoufox` and `firefox`, the host otherwise. `persona: "on"` and `"off"` replace the decision (`config-on`, `config-off`) and it stays when the setting goes back to `auto`. `waymark profiles --retire NAME` (MCP `profiles {"action": "retire"}`) gives the profile a new Persona and new cookies, and sets it to Persona (`retired`) from its next start.

In the desktop app a host names a version of Windows or macOS in its client hints as well. Up to 0.43 that was 15.0.0 (macOS: 14.0.0) on every computer. An account whose sites have not seen that yet has `ownSystem` in `persona-mode.json` and names the version this computer has. All others go on with the one their sites know.

### Time zone and languages (`geo`)

| `geo` | The Persona's time zone and languages |
|---|---|
| `auto` | Those of the country, and the time zone, its traffic is measured to leave from. When that cannot be measured, those of the region of its [pool](proxy.md#the-proxy-pool) node. |
| `domestic` / `international` | Those of the country the domestic / international side of the egress reports. |
| a country code | That country's, with its main time zone. |
| `host` | This machine's. |

When the profile starts, Waymark asks where its traffic leaves, through the profile's own network path (its proxy, PAC rules or system routes): the domestic side from ipip.net, the international side from ipinfo.io, then get.geojs.io, then ipapi.co. Services like these count what an address asks and refuse it for the rest of the day, so the answer is kept: `www.cloudflare.com/cdn-cgi/trace` is asked for the address first, and a network (IPv4 /24, IPv6 /48) whose place is known is not asked about again for seven days (`network.placeDays`). The place is kept under a salted hash of the network. Both sides are asked at once and the answer takes at most 4 seconds. The time zone is the one the echo reports (Los Angeles and New York are both `US`). The result is stored in `persona.json`; without an answer the stored geo stays.

When the place of an address is not known and all of them refuse it (HTTP 403 or 429, in the ledger as `egress.place_refused`), ipip.net and Cloudflare still name the country, and nobody names the time zone. A profile that was measured in that country before then keeps its time zone and its position. One that never was takes this computer's time zone if it has no proxy and that zone lies in the country, and the country's main zone otherwise, until a complete answer comes.

These services disagree about many addresses, and which of them answers depends on which ones refuse that day. So what one of them said holds until the same one says something else, or until Cloudflare, which always answers, has another country for the exit than it had then. Two opinions about one address are no move, and `geoAlignment` does not call them `drift`.

A profile on a managed-pool node leaves through that node, so what was measured there decides, in this order: the exit measured now (the international side first; two sides that differ are no ambiguity here), then what was measured earlier through the same node, and only for a node that was never measured the country in its label. A provider's label is a claim: a node called `JP` that leaves in the United States gives the profile a United States time zone and languages.

The time zone does not change while the profile runs; a change of egress is aligned at the next start.

When the managed pool moves a running profile to another node, that next start comes by itself for an anonymous profile (`cookies.anonymous`): once no call works in its tabs, nobody holds them and no form is filled in, Waymark parks the profile, and its next use starts it with the time zone and languages of the new exit, its tabs kept. At the latest this happens with its next navigation. The ledger records `persona.realign`. A profile that may be signed in is never restarted for this: it keeps its session, is reported as `drift`, and `driftAction` says what to do. The desktop app's own (Electron) tabs are also only reported.

Under `auto`, when the two sides leave from different countries (a rule-based TUN or proxy that sends domestic sites one way and the rest another), which one the profile's sites see depends on the site. The profile then keeps this machine's time zone and languages and is reported as `ambiguous-split-egress`; set `geo` to `domestic`, `international` or a country code for it.

The Persona also has a position for `navigator.geolocation`, so a site that is allowed to ask does not get this machine's. It is a fixed point 150 to 550 m from the city the echo reports, different for each profile and each installation. Without an echoed city it is near the country's main city (the 55 countries Waymark has one for, in their main time zone); otherwise the browser answers "position unavailable". Under `geo: "host"` the machine's own position stays.

### Habits: how a profile types and points

Each profile types and points like one person: words a minute, how long a key is held, how often keys overlap, how fast and how curved the pointer moves. They are drawn once, at the profile's first use, from a seed kept in the [profile store](#where-this-is-kept), and stay the same across restarts, a trip to the trash and a change of the device. Two profiles differ, and so does a copy from its original. A profile made before this release gets its habits at its next use; nothing else about it changes.

The spread comes from published studies of people: 168,960 typists (Dhakal and others, CHI 2018) and the mouse studies in Soukoreff and MacKenzie (2004). No profile types slower than Waymark did before, about 41 words a minute.

A number you set wins: `browser.typing`, a site rule, `profiles.<name>.typing`, a call's `typing`, or `browser.mouse` ([plugins.md](plugins.md#keyboard-provider)). The `normal`, `fast`, `burst-paste` and `instant` tiers keep their own numbers. A phone with touch enters text at once, so it has no typing speed. The console shows the device and the typing speed in the menu of a profile.

### What the listing says

`profiles` (`waymark profiles`, `GET /api/profiles?profile=NAME`) reads only: it writes neither `persona.json` nor `persona-mode.json`. For each profile:

- `identity`: the latest application reported by an engine for this profile in this process: `{"mode", "reason", "engine", "applied": true, "lastAppliedAt", "engineChrome"}`. Without such a record, a profile with no tabs reports `"reason": "not-launched"`, and one with tabs reports `"reason": "not-applied"`. These are not per-tab assertions. `identity.engineFreshness` is `stale` when the engine's Chromium is two or more majors behind the local stable Chrome, `current` otherwise; it is absent when either version is unknown.
- In server mode, including headless mode, explicit `chromium` uses the server's own Chromium context for each profile. It uses the existing profile directory, not an extra `engine-chromium` subdirectory. Its `browser.launch` event has `detail.route: "server-profile"`. This describes routing; check `identity.applied` separately.
- `geoAlignment`: `aligned` (the Persona's country is where the traffic leaves, or the pool node's region), `explicit` (it is the country `geo` names), `host`, `ambiguous-split-egress`, `drift` (the traffic now leaves from another country or time zone; the next start aligns it, the ledger records one `persona.geo_drift`, and `driftAction` says how to get there), or `unverified` (no egress answer yet).
- `signInWarning` (Windows, for a profile in Chrome, Edge or Chromium that is not anonymous): present only when Windows data protection does not work in the session Waymark runs in. These browsers then show a person as signed in but write no cookie to disk, so the sign-in ends when the browser closes. Waymark finds out with one encrypt and decrypt round trip over random bytes, which it does not store. `waymark doctor` reports it as a failed check, the profile card in Settings shows it, and a sign-in request to the person says so. Waymark does not save such cookies itself: that needs an encrypted store, and plain text is no substitute.
- `observedRoute` (with `network.checkEgress` and a country code in `geo`): where the egress check already made saw the traffic leave, beside the selection and never instead of it. `status` is `match`, `mismatch` (one observed country, a different one), `split` (the two sides disagree, so which one sites see is unknown) or `unknown` (no side named a country). `geoAlignment` stays `explicit` and the Persona is not changed; a mismatch means the route, not the selection, needs a look. Without `checkEgress` nothing is probed and the field is absent.
- `nodeExit` (a profile on a managed-pool node): `{"node", "label", "measured", "status", "observedAt"}`, the country in the node's label beside the country it was measured to leave from. `status` is `match`, `mismatch` (the label is wrong; the profile follows the measurement) or `unknown` (not measured yet, or the label names no country). Selecting nodes with `region:XX` still goes by the label.
- `persona`: a summary of the Persona (Persona mode only): what the running browser presents, or, for a profile that is not running, what its next start will. When its settings changed since the last start, the listing asks for the exit over the profile's own proxy without starting its browser. `nextGeo` appears when the next start will present another time zone than the running browser does. `egress` gives both observed exits with their countries. `egress.mismatch` says the two sides leave through different exits. When one side answers over IPv6 and the other over IPv4 (`dualStack: true`), the addresses always differ, so the countries decide; without both countries it is `null`.
- `egress.dns` (a running profile behind a proxy, with `network.checkEgress` and `network.checkDns`): the resolver that looked up a one-time name for the profile's own browser, `{"resolver", "country", "status"}`. `match` means it is in the country the traffic leaves from. `mismatch` means it is elsewhere: this machine's resolver, or a public one the exit uses.
- `sharedExit` (only when other profiles leave through the same exit): `{"id", "with", "measured", "overLimit"}`. Sites count these profiles as one visitor, and so do the limits ([proxy.md](proxy.md#several-profiles-behind-one-exit)).

The ledger records `persona.applied` each time an engine applies a profile's identity, with the engine, its Chrome version and the geo alignment. Waymark's own windows (the window frame, the console, notifications) use a session of their own and present nothing of any profile.

### Engines and a patched kernel

In **Settings > General > Browser mode**, choose the default for future accounts
or select a named account. Save the change and open the account again. Changing
the default never rewrites existing accounts. An explicit engine chosen when
creating an account takes precedence over that default.

- **Original** restores the account's engine preference and the previous selection rules.
- **Compatibility** retains the usual compatibility patches and does not substitute
  a pinned kernel for Chromium. On a stock installation this can behave like Original.
- **Kernel** uses a preconfigured local executable in a separate browser data
  directory. Expect to sign in again. Returning to the original mode leaves
  both directories in place. Close open and parked tabs before switching.
  This mode is unavailable for a synced profile or a lab-only build.

To provision the option, set `browser.modeKernel` in the trusted startup
configuration, using the same local path and SHA-256 format shown below.
Restart the instance after provisioning. The console cannot set an executable,
upload it, or approve a new digest. A missing or changed file blocks startup
instead of opening another browser. Where only the older `browser.kernel` is
set, it is also available to Kernel mode. Use `modeKernel` for new setups:
unlike `kernel`, it does not change legacy Chromium accounts.

The equivalent command is `waymark profiles --configure work --browser-mode compat`;
use `kernel` or `original` for the other choices. A profile's choice stays on this
computer. Session storage is not a replacement for a backup.

Waymark knows its engines from one registry (`src/browser/engine/EngineProviderRegistry.ts`, descriptors in `src/browser/engine/providers/`): where each is installed, its version and what it can do. A version is read once per binary and read again only when the file changes, as after a browser update. Camoufox and Firefox Personas carry the installed engine's version in their User-Agent. `firefox` means the build Playwright ships (`npx playwright-core install firefox` in the app folder): an ordinary Firefox opens but cannot be driven, and Waymark says so. `waymark doctor` lists the engines with their versions and marks a Chromium-family engine two or more majors behind the local Chrome as stale.

Real Chrome and Edge stay the default. The [Windows research build](../kernel/README.md) requires a separate, explicitly marked lab directory. Do not use it for signed-in accounts. Separately, a power user can supply a local kernel for profiles whose engine is `chromium`:

```json
{ "browser": { "kernel": { "path": "D:/kernels/moltskin/chrome.exe", "sha256": "<64 hex characters>" } } }
```

- The file must hash to `sha256`. Waymark reads the executable again before probing and at launch, even if its size and timestamp match. Use an independently trusted digest and a read-only install directory: the executable pin alone does not cover adjacent libraries or prevent a concurrent local replacement.
- Waymark downloads no kernel: `url` is refused (http, file and any host; the list of allowed hosts is empty in this version).
- Waymark asks the binary `--version --moltskin-capabilities` once per file and passes only the switches its answer names for the capabilities it has (`kernel.fontFilter`, `kernel.webglFamilies`, `kernel.canvasNoise`, `kernel.audioNoise`, `kernel.webrtcPublicIp`). The answer is JSON `{"capabilities": {"kernel.fontFilter": "--switch"}}` or lines `kernel.fontFilter=--switch`; anything else in it is ignored. Where the kernel does WebGL names or canvas and audio noise itself, the Persona's script for them is left out.

### Isolated runs (`isolation`)

For a harness that must own a run's network and workers, a profile can start isolated (off by default):

```json
{ "profiles": { "eval": { "proxy": "http://127.0.0.1:8899", "isolation": { "serviceWorkers": "block", "extraArgs": ["--proxy-bypass-list=<-loopback>"] } } } }
```

- `serviceWorkers: "block"`: a page's `navigator.serviceWorker.register()` is refused with `SecurityError`, and requests bypass any worker the profile registered before, so request interception sees every request. On Camoufox and Firefox the preference `dom.serviceWorkers.enabled` is turned off instead.
- `extraArgs`: launch switches from an allow-list, nothing else. Today it holds `--proxy-bypass-list=<-loopback>`, which sends `localhost` and `127.0.0.1` through the configured proxy instead of around it (on Gecko: `network.proxy.allow_hijacking_localhost`). Any other switch is refused when the settings are read, with the list of allowed ones.
- `browser.isolation` sets it for every profile that has none of its own; an in-process embedding passes the same key in its configuration.
- It applies when the profile's browser starts: Chrome, Edge, Chromium, Camoufox and Firefox. The desktop app's own Electron tabs are not changed.
- `waymark status` (`GET /api/status`) lists the profiles that start isolated under `isolation`, with the effective values.

## Data, removal, renaming

- In the desktop app each profile's data is in `userDataDir` (default `APP/data/electron-profile/profiles/<name>`), including its own `waymark-session-cookies.enc`; `default` keeps `APP/data/electron-profile/` as before.
- With the Chrome driver (`npm start`, Playwright launching Chrome) each named profile is a Chrome profile of its own in the same place, launched when it is first used.
- **Delete** (`waymark profiles --delete NAME`, the console's **Move to trash**, `DELETE /api/profiles/NAME`, `profiles {"action": "delete"}`) moves a profile to the trash. It is refused while the profile has open or parked tabs or a person works in it (`PROFILE_BUSY`, HTTP 409): close them or hand it back first. The profile leaves the settings file; its folder, sign-ins and settings, group and external id are kept. The console does this, a group and another exit for [several accounts at once](several-at-once.md).
- **Restore** (`--restore NAME`, **Restore** in the console's trash) puts it back as it was. Waymark notes what the folder is when it is trashed (device, inode, birth time). If the folder was moved, replaced or made a link since, restore and purge are refused with `PROFILE_DIR_CHANGED` and nothing changes.
- **Purge** (`--purge NAME`, **Delete for good**) removes the profile and its folder in two steps: the store notes the folder first, then the folder is moved aside and removed. If that fails (a file held by another program), the next start tries again, on that folder only, and so does a new profile of that name before it is made: it never starts with what the one before left. A folder that a profile in the settings uses is not removed. A folder you chose with `userDataDir` outside Waymark's own profile folders is never removed; Waymark says so and leaves it.
- `--trash` lists the trash and folders still to be removed.
- A trashed name stays reserved, including for `configure`. Restore or purge it before reusing the name. If the browser cannot close, the profile stays in settings. A profile that is put back into the settings file by hand, with the same folder, leaves the trash.
- Removing a profile from the settings file by hand still works: its data stays, as before. Renaming a profile makes a new, empty one: move the old folder to the new name first (or set `userDataDir` to the old folder).

## On another computer

**Keep in sync** in a profile's menu, or `waymark sync enable NAME --folder FOLDER`, keeps a profile the same on several of your computers, encrypted, through a folder, share or bucket of your own ([sync](sync.md)). While it is open on one of them it does not open on another.

## Export and import

If a profile is opening or changing, its import row fails without changing the profile. Other rows continue. Retry the failed row when the profile is idle.

`waymark profiles --export profiles.json` (or `GET /api/profiles/export`, the console's **Export**) writes every profile's settings, group, external id and the templates as JSON with `"formatVersion": 1`. It holds no secret: a proxy keeps its address and loses its user name and password (`"omitted": ["proxy login"]`), and a folder of this machine stays out.

`waymark profiles --import profiles.json` (or `POST /api/profiles/import`, **Import**) reads such a file or a plain list of rows `{"name", "externalId", "group", "options"}`. A row with an `externalId` lands on the profile that has it, whatever its name; one without lands on the profile of its name. Importing the same file twice changes nothing the second time, and importing a profile's own export keeps its proxy password and folder. Each row is its own step: a row that fails (an unknown setting, a country that does not exist) is listed under `failed` and leaves the other rows as they are.

## From an installed browser

`cookies {"action": "sources"}` (`waymark cookies sources`) lists the browsers of this computer. An import takes what is asked for into a profile and changes nothing in the browser it reads:

```json
{"tool": "cookies", "action": "import", "fromBrowser": "chrome", "domains": ["example.com"], "profile": "work", "parts": ["cookies", "storage"]}
```

```bash
waymark cookies import --from-browser chrome --domain example.com --profile work --parts cookies,storage
```

| Part | What comes, and how |
|---|---|
| `cookies` | The default. Cookies of the domains and of their sign-in hosts. App-Bound ones (`v20`) and those sealed with a Linux keyring that does not answer are counted and left out. |
| `storage` | `localStorage`, `sessionStorage` and IndexedDB of the `domains`, which have to be named. Many sites keep their sign-in there. Items are added; a database of the same name is replaced. What was there is put back when something fails. `sessionStorage` belongs to a tab: the answer names the `page` that is left open with it, and the site is opened in that tab. |
| `bookmarks` | Into a folder with the name of the source, without those the profile has already. Only `http` and `https`; with `domains`, only of these. |
| `history` | Visits are added, each once; with `domains`, only of these. The profile needs a history of its own first, which it has after one page. |

- Bookmarks and history go into the files of a closed browser. Park the profile first (`profiles {"action": "park", "profile": "work"}`); the answer says so when its browser runs.
- Waymark reads copies in a temporary folder and deletes them afterwards. It copies only these parts, never `Login Data`, `Local State`, `Preferences` or the data of extensions, and follows no link in the source profile.
- An answer in `storage.skipped`, or `skipped` in `bookmarks` and `history`, says why a part did not come. Left out are: what a site stored inside another site, keys that a site made not extractable, storage in profiles that run in the Electron engine, and everything but cookies from Firefox.
- IndexedDB is read by a browser without a window and without a network, as new as the one that wrote it.
- On Linux the key comes from the login keyring through `secret-tool` (package `libsecret-tools`).
- The answer and the audit log name sites, counts and reasons, never a value.

## Extensions

An extension is installed once, in `data/extensions/<id>/`, and each profile lists the ones its browser loads: `waymark profiles --configure work --extensions ID,ID` (or `extensions` in `profiles configure`, the settings file's `profiles.<name>.extensions`). A profile that lists none loads none, and another profile's extensions never reach it.

- **Install**: `waymark profiles --install-extension FILE` (or `POST /api/extensions {"file": ...}`, `profiles {"action": "extensions", "extension": FILE}`) takes a `.zip` with a `manifest.json` (Manifest V3 or V2) or a `.crx` from the Chrome Web Store (CRX2 or CRX3, whose signature is checked). `--list-extensions` lists them and which profiles load each; `--remove-extension ID` removes one that no profile lists.
- **The id stays the same.** Chrome takes an extension's id from the `key` in its manifest, or from the folder when there is none, so the same package loaded from two places got two ids and lost its storage. Waymark writes a `key` into each manifest: the package's own (the CRX's key, or `key` already in the manifest), otherwise one made from the extension's name. Installing the same package again keeps its id and replaces it in place; the id is in the list.
- **What is refused**: an entry that climbs out of the folder (`../`) or is a link, an archive larger than 200 MB unpacked or with more than 20,000 entries, a CRX whose signature does not match, a `key` that is not a public key. Nothing is left behind: a package is unpacked aside and swapped in only when complete.
- **Which browsers load them**: Google Chrome, Edge, Chromium and Chrome for Testing. Chromium, Edge and Chrome up to 136 take the listed extensions with `--load-extension`; Google Chrome 137 and later ignore that switch, so Waymark hands them over right after each start, before the first page. An extension keeps its id and its data across restarts. If Chrome refuses one, the profile starts without it, and the answer to `--configure`, `--list-extensions` and `profiles {"action": "extensions"}` says why (`branded-chrome`) and what to use instead.
- **Who may change them**: a person (the console, the command line, a local call) installs, removes and assigns extensions. An agent may do so only after you set `extensions.agentInstall` to `true` in the settings; until then it gets `ACTION_DENIED`.
- A change to a profile's list closes its idle browser, like a change of engine; the next tab opens with the new list.

## Where this is kept

The settings file holds the settings of every profile that runs: an older release, and an edit by hand, still work with it. `profiles.sqlite` beside it holds what the file cannot: when each profile was made, its group, external id and template, the templates, the seed of its habits, the trash (with secrets sealed as in the settings file) and the folders still to be removed. The first start of 0.33 makes it from the profiles of `settings.json` and `electron-settings.json`, after the copy every upgrade makes ([local-data.md](local-data.md#upgrades)); a profile added to the settings file later gets its record when it is first seen.

Which setting may be exported, copied, changed while a profile runs and what a change closes is one table, `src/core/profileSchema.ts`.
- Waymark opens the profile's storage when a tab needs it or when Waymark checks its exit.

## Several agents at once

Each agent works in its own tabs as before; the profile is a property of the tab, not of the agent or the session. Two agents can work in two profiles' tabs at the same time. An agent's "current tab" (page left out) is the tab it used last, whatever its profile, so with several profiles pass `profile` to `navigate` or the tab id to every call.

## Limits

- Without the desktop app (the Chrome driver), Waymark's own requests (download, auth_status probes) use Node's network, which knows no proxy: a request whose address goes through a proxy, a redirect included, is refused rather than sent directly (`download` with `USAGE`, `auth_status` in the `error` of that site; its mode `cookies` needs no request). The desktop app has no such limit.
- Each profile is a Chromium storage partition, so the memory it takes grows with the tabs open in it, like any tab.
