# Secret store

[简体中文](secret-store.zh-CN.md)

Waymark seals what it stores that could sign somebody in: proxy logins, pool subscriptions and their nodes, session-cookie snapshots and saved sign-ins. The key is kept by the operating system. If Waymark cannot seal a secret it does not store it; it never falls back to plain text.

## What is sealed

| Secret | Sealed file |
|---|---|
| User name and password in `profiles.<name>.proxy`, `proxy.default` and `proxy.rules[].server`; `network.subscriptions` | `data/secrets/settings.enc`. The settings file holds a reference, such as `http://{secret:login-3f9a…}@host:port`. |
| Addresses and signing secrets of [`notifications.channels`](notifications.md) | `data/secrets/settings.enc`, with a reference in the settings file |
| Nodes of the managed pool | `data/network/nodes.enc` |
| Session cookies of each Electron profile | `waymark-session-cookies.enc` in the profile's folder |
| Session cookies of a profile in Chrome, Edge, Chromium, Firefox or Camoufox; all cookies of the first three where Windows cannot encrypt them and the key is a file ([below](#when-windows-cannot-encrypt-cookies)) | `waymark-engine-cookies.enc` in the profile's folder |
| [Saved sign-ins](protected-login.md) of all profiles | `waymark-login.bin` in the default profile's folder |

Each file is AES-256-GCM (`wmenc:v1:<key id>:…`), readable by your user only. `data/secrets/keyring.json` lists the key ids and the sealed files. It holds no usable key.

Write a proxy password or a subscription into the settings file as before. Waymark seals it at the next start and leaves the rest of the file as you wrote it. Files that versions up to 0.29 wrote in plain text are sealed at the first start and removed once the sealed copy has been read back.

## Where the key is

| `WAYMARK_KEY_BACKEND` | Key kept by |
|---|---|
| `os-dpapi` | Windows, for your Windows account |
| `os-keychain` | macOS, in the login keychain |
| `os-libsecret` | Linux, in GNOME Keyring or KWallet. Needs `secret-tool` (package `libsecret-tools`). |
| `electron-safe-storage` | Electron's safeStorage. Used when the one above cannot be. |
| `file` | A plain file, `data/secrets/<key id>.key`, readable by your user only |

Set it as a variable, or as `"environment": { "KEY_BACKEND": "file" }` in the instance's configuration file, where it holds however Waymark is started.

Leave it unset to use your system's own store. `file` is never chosen for you: set it on a server without a keyring, if the folder's permissions are protection enough. `/api/health` then shows `"weak": true`.

Without a usable key store Waymark starts, prints why, and stores no new secrets: session cookies end with the app, and pool nodes are fetched again at each start. Plain-text files of an older version stay in use and are listed under `secrets.plaintext` in `/api/health`.

## When Windows cannot encrypt cookies

Chrome, Edge and Chromium encrypt cookies with Windows' data protection. In some sessions it does not work, for example after an update restarted the computer and nobody has signed in since. The browser then shows you as signed in and saves nothing, so the sign-in is gone when it closes. Waymark says so in `profiles`, on the profile card and in `waymark doctor`.

1. **Unlock the computer or sign in to Windows with your password, then restart Waymark.** If `waymark doctor` no longer complains, sites stay signed in as usual.
2. **If that does not help,** set `WAYMARK_KEY_BACKEND=file` for Waymark and restart it. It then keeps the cookies of these browsers itself, sealed, about every ten seconds, and gives them back before the first page loads. The key is a file that your Windows user can read, which is weaker than Windows' own protection: do not copy or back up `data/secrets` together with the profiles. Anonymous profiles are not kept. It goes on doing so when Windows works again, so the next time it does not costs no sign-in; take the setting away and run `waymark secrets --rotate` to end it.

## Check and change the key

```bash
waymark secrets            # state, key store, key id, number of sealed files
waymark secrets --rotate   # new key; seals every file again and removes the old key
```

If Waymark is stopped or crashes during a change, the next start finishes it. A change that fails is taken back. If a profile's disk is not connected, its files keep the old key until a later `--rotate` reaches them.

After `--rotate`, backups made before it can no longer be opened on macOS and Linux, because their key is gone.

## When Waymark refuses to start

`SECRET_STORE_UNAVAILABLE` means that sealed files exist and their key cannot be read. Waymark changes nothing in that state.

- **The keyring is locked or not running:** unlock it and start again.
- **`data/secrets` is missing or damaged:** restore the folder from a backup.
- **The data came from another computer or user account:** the key did not come along. Copy the settings with the passwords typed in again.
- **The key is lost:** stop Waymark and delete `data/secrets` and the files that the message names. In the settings, replace each `{secret:…}` with the password or subscription. Sign in to your sites again.

Versions up to 0.29 cannot read sealed files. To go back to one, restore the backup made before the upgrade.

## Limits

- This protects files that are copied, backed up or read by another user. A program that runs as you can ask the operating system for the key.
- `config/local.json`, and a file named by `WAYMARK_CONFIG`, are not rewritten, because several instances may share them. Keep passwords in the settings file. Waymark reports it if it finds one elsewhere.
- Deleted plain-text files can remain on the disk, and in backups, until they are overwritten. If such a disk or backup was exposed, change those passwords.
- Chromium protects its own cookie database, and Waymark does not change that.
