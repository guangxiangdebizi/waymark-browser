# Backup and restore

`waymark backup` saves what you would miss if this computer were gone, and nothing Waymark or the browser makes again; `waymark restore` puts it back.

```sh
waymark backup                          # waymark-backup-<time>.zip here, for this computer
waymark backup moving.zip --portable    # for another computer or user: asks for a passphrase
waymark restore moving.zip --dry-run    # what it would restore; works while Waymark runs
waymark stop && waymark restore moving.zip
```

## What is in it

| Kept | Left out |
|---|---|
| Settings files, profile store (groups, templates, trash), proxy exits, interface layout | Browser caches: `Cache`, `Code Cache`, `GPUCache`, shader caches |
| Sealed secrets: proxy passwords and subscriptions, pool nodes, cookie copies, stored passwords | Lock files and files being written |
| Each profile's identity (`persona.json` and the like), open tabs, cookies, Local Storage (also in the one-file form of newer Chromes), IndexedDB, bookmarks; the installed extensions (`data/extensions/`) | Any key: `*.key` files (`WAYMARK_KEY_BACKEND=file`) never go in |
| Schedules with the results and files of their runs, access tokens (their hashes), skills, saved step sequences, stopped workflows | History: the ledger, screenshots, task history, downloads |

To go on with a profile on another computer day by day, use [sync](sync.md); a portable backup is for moving everything once.

The list is `src/browser/backup/archiveSpec.ts`; the sealed files come from the secret store's own list, so a new kind of secret is backed up the day it exists. A database is copied as one consistent file (`VACUUM INTO`), also while it is open. A Chromium storage folder copied while that profile's browser runs may be a moment behind; park the profile first for an exact copy.

A settings file that still holds a password in plain text is sealed before the backup, as at a start. If this computer's key store cannot seal it, the backup is refused and nothing is written.

## For this computer or for another one

- **This computer** (default): sealed files go in as they are, with the list of keys but never a key. Only this computer, as this user, can open them. The backup is signed with a key derived from the secret store's key, so a changed backup is refused. On another computer the restore is refused, and says to make a portable backup.
- **Portable** (`--portable`): each sealed file is opened and sealed again with a key made from your passphrase (12 characters or more; PBKDF2-HMAC-SHA-256 with 600,000 iterations and a random salt, as the OWASP Password Storage Cheat Sheet gives). A restore seals each secret again with the new computer's own key. A profile's `userDataDir` names a folder of the old computer, so it is left out; the profile uses Waymark's own folder there.

Chromium keeps its own cookie database encrypted with the operating system's key. On another computer those cookies do not open; the sign-ins Waymark keeps itself (the cookie copies above) do.

## How a restore keeps your data safe

1. Before anything is written, the whole archive is checked: no entry outside its folder (`../`, an absolute path, a drive letter), no link, at most 200,000 entries and 64 GB, no entry that inflates more than 1,000 times or beyond what it claims (a zip bomb), the signature (the passphrase, or this computer's key) and each entry's SHA-256. Any of these refuses the restore with nothing changed.
2. Each file or folder is unpacked beside the one it replaces, on the same disk, as `NAME.restore-<time>`.
3. One by one, the old one moves aside (`NAME.restore-rollback-<time>`) and the new one into its place. If any step fails, every one is put back. If putting back fails too, the old ones stay as `.restore-rollback-<time>` and the error names each; rename them back by hand.
4. A portable backup's secrets are then sealed with this computer's key.

Waymark running holds these files, so a restore waits until it is stopped; `--dry-run` works any time.

## Over HTTP

For the owner only (`admin`): `POST /api/backup {"file": "/full/path.zip", "passphrase": "…"}` writes a backup on this computer (to `data/backups/` without `file`). `POST /api/backup/restore {"file": "…", "dryRun": true}` says what a restore would do; a restore itself is refused while Waymark runs. Both can take minutes with a lot of data, and Waymark serves everybody else meanwhile. Until a backup is whole its file ends in `.part`. A backup holds every profile's sign-ins: keep it like the profile folder.
