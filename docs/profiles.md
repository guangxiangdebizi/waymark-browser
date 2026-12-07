# Profiles: several accounts side by side

[中文](profiles.zh-CN.md)

A profile is browser storage of its own: cookies, local storage, IndexedDB, cache, and Waymark's copy of the session cookies. Every tab belongs to one profile for its whole life. Two tabs of the same site in two profiles are two separate sign-ins, open at the same time. Signing in to account B in one tab no longer signs account A out of another, and there is no need to sign out and in again to switch accounts (issue #24).

`default` is the profile Waymark always had (`browser.userDataDir`). Without any configuration it is the only one, and nothing about it changes: same folder, same cookies, same behaviour as 0.7.6.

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

Restart Waymark after changing profiles. A mistake (an invalid name, a proxy address that does not parse) stops Waymark at startup with a message naming the setting, rather than letting it run with traffic going the wrong way.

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
- Everything a tab opens stays in its profile: a `target=_blank` link, `window.open`, and "open link in new tab", "open image in new tab", "duplicate tab" and the selection search in the window's menus. The new-tab button and Ctrl+T open a `default` tab.
- `download` uses the cookies and the network of the tab's profile. `auth_status` checks one profile per call (default when left out); with profiles declared its result has `profile` and the list of `profiles`.
- In the window every tab of a named profile has a stripe in the profile's colour and its label in front of the title.
- The ledger marks every step taken in a named profile's tab with `"profile": "<name>"`.

## What a profile separates, and what it does not

Separated: cookies, local storage, IndexedDB, cache, service workers, permissions granted to sites, and the network exit when the profile (or a rule) has a proxy. Behind a proxy, WebRTC is kept to the proxied path (`disable_non_proxied_udp`), so a page cannot learn the machine's own address through it.

Not separated: the device fingerprint. All profiles run in the same browser, with the same user agent, language, time zone, screen, fonts and canvas and WebGL output. A site that links accounts by fingerprint can still see that they come from one browser. If you route a profile through a proxy in another country, its time zone and language still say where the machine is.

## Data, removal, renaming

- In the desktop app each profile's data is in `userDataDir` (default `APP/data/electron-profile/profiles/<name>`), including its own `waymark-session-cookies.json`; `default` keeps `APP/data/electron-profile/` as before.
- With the Chrome driver (`npm start`, Playwright launching Chrome) each named profile is a Chrome profile of its own in the same place, launched when it is first used.
- Removing a profile from the settings does not delete its data. Tabs already open in it keep working until Waymark restarts; after that, asking for the profile by name is refused with the list of profiles there are. Delete the folder to remove the data. Renaming a profile makes a new, empty one: move the old folder to the new name first (or set `userDataDir` to the old folder).
- An unused profile costs nothing: its storage is opened the first time a tab of it is.

## Several agents at once

Each agent works in its own tabs as before; the profile is a property of the tab, not of the agent or the session. Two agents can work in two profiles' tabs at the same time. An agent's "current tab" (page left out) is the tab it used last, whatever its profile, so with several profiles pass `profile` to `navigate` or the tab id to every call.

## Limits

- The Chrome driver cannot answer a proxy that asks for a user name, and Waymark's own requests (download, auth_status probes) there use Node's network, which knows no proxy: a request whose address goes through a proxy is refused with `USAGE` rather than sent directly. The desktop app has neither limit.
- Each profile is a Chromium storage partition, so the memory it takes grows with the tabs open in it, like any tab.
