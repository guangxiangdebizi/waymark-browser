# One profile on several of your computers

A profile that is kept in sync goes on at your other computer where you left it: signed in, with what its sites stored, as the same device. It is encrypted on your computer and kept in storage of your own, a folder both computers see, a WebDAV share or an S3 bucket. No Waymark server takes part, and it is off until you turn it on for a profile.

## Turn it on

1. In the console, **Accounts**, open the profile and choose **Keep in sync** in its menu (**…**).
2. Choose the folder: one in OneDrive, Dropbox or Syncthing, or on a network drive. Give a passphrase of at least 12 characters.
3. On the other computer: **Settings → Storage and sync → Sync between your computers → Bring an account from another computer**, the same folder, the same passphrase.

That is all. From then on the profile is fetched before its browser opens and sent after it closes. The passphrase is asked once per computer; the [secret store](secret-store.md) keeps it, never in plain text. **It cannot be reset.** Without it nobody can open what is in the folder; your own computers still have their copies.

From a terminal, by you and not by an agent:

```sh
waymark sync                                         # how each profile stands
waymark sync enable shop --folder ~/OneDrive/Waymark # asks for the passphrase
waymark sync enable --folder ~/OneDrive/Waymark      # which profiles are there
waymark sync push shop                               # send now; the browser has to be closed
waymark sync pull shop                               # fetch now
waymark sync resolve shop --keep here                # or: there, a version id, --open-anyway, --agree
waymark sync disable shop                            # stop on this computer; the storage keeps its copy
```

`--webdav URL --user NAME` keeps it on a WebDAV share such as Nextcloud, `--s3 BUCKET --access-key ID` in a bucket (`--endpoint` for a store other than Amazon's). Addresses start with `https://`; `http://` is accepted only for an IP address in your own network and for `localhost`.

Agents see `sync: {state, text, needsPerson}` for each such profile in `profiles` with `action: "list"`. They may send and fetch. Turning it on or off, passphrases and every choice below are for a person.

## What the status says

| Status | What it means | What you do |
|---|---|---|
| In sync | Both have the same. | Nothing. |
| In use on *computer* | Its browser is open there, or that computer has not sent its last changes. | Close it there. If that computer cannot do so any more: **Open it here anyway**. |
| Newer on *computer* | It is fetched when you open the profile. | Nothing. |
| On its way to this computer | A newer version is known and its files have not all arrived. | Wait for OneDrive or Syncthing. The profile does not open half fetched. |
| Not sent yet | The storage could not be reached when it closed. | Nothing: it is tried again every minute. |
| There are two copies | Both computers changed it. Both copies are kept. | Choose one. The other stays under **Earlier copies**. |
| Its browser ended unexpectedly | A crash or a power cut. This computer's copy was *not* sent. | Keep this computer's copy, or go back to the last one that was sent. |
| It needs your agreement | See [below](#moving-to-another-system). | Read why and agree once. |
| The storage cannot be reached | Nobody can know whether the other computer has it open. | Connect, or **Open it here anyway**: if it is used there as well you get two copies to choose from. |

A profile that is in use elsewhere, or waits for you, does not open: tools answer `PROFILE_SYNC_LOCKED`, `SYNC_NEEDS_PERSON`, `SYNC_CONFLICT` or `SYNC_OFFLINE` with what happened, that nothing was changed, and the next step.

## What travels

| Travels | Stays on each computer |
|---|---|
| Cookies, those of the session included | Caches, history, downloads, open tabs, `sessionStorage` |
| Local Storage and IndexedDB | Storage of embedded third-party frames that Chrome keeps apart (`WebStorage/`), service workers |
| The profile's settings, its group, its proxy with login | A proxy that is a program of one computer (`127.0.0.1`, `pool:…`) and the profile's folder path |
| The [persona](profiles.md): the device its sites know | Access tokens, the ledger, the network record, notes about the profile |
| The list of its extensions | The extensions themselves and their data. One that is not installed here is named in the profile's status; the rest load |

Cookies are asked from the browser and given to it, not copied as a file, because Chrome encrypts its cookie file with a key of the computer.

It works for profiles in Chrome, Edge and Chromium. Not yet for Waymark's own window (Electron), Camoufox and Firefox, anonymous profiles and engine shards: they are refused with the reason.

## Moving to another system

A profile keeps its device. Four things may make the other computer look different to its sites, and Waymark asks you once before it goes on:

- the other computer runs another system;
- the profile shows its sites the real computer, not a device of its own;
- its proxy is a program of the other computer, so here it would go out another way;
- its data was written by a newer version of the browser, which an older one may not read and would drop.

Your agreement holds for that pair of circumstances, on this computer.

## What is guaranteed, and what is not

Waymark holds to this with every storage:

- **Nothing is overwritten.** A version is written once under a name of its own and lists the versions it comes from. Two versions that do not know each other are both kept, and you choose.
- **Every computer sees the same.** Which versions there are, and which are newest, is worked out from the files, not from their dates or the clock.
- **Nothing half arrived is used.** Each file is authenticated under its name; one that is short, changed or misplaced counts as not there. Files that a provider renamed into conflict copies are read under any name.
- **A crash sends nothing.** Only a browser that closed properly is sent by itself.

Whether **two computers can open it at the same moment** depends on the storage:

| Storage | Two computers at once |
|---|---|
| S3, WebDAV | Excluded, if the store honours `If-Match` and `If-None-Match`. Waymark tries that out when you set it up, and otherwise treats the store like a folder. |
| A network drive | Excluded as long as both computers see each other's files at once. Each writes its own request, looks for the other's, and the computer with the lower id goes first. |
| OneDrive, Dropbox, Syncthing | **Not excluded within the time a file takes to arrive.** No program can lock a folder that two computers have two copies of. If you open the profile on both within that time, you are told on both as soon as the files meet, and get two copies to choose from. |

With a folder the same computer therefore goes first whenever both ask at the same instant. Nobody waits for ever: the other gets `PROFILE_SYNC_LOCKED` and may ask again.

A computer that is gone keeps the profile until you say **Open it here anyway**. Waymark does not take it over after some time, because a laptop that sleeps looks the same from here.

## What is in the folder

`waymark-sync/` in the folder you chose, or the prefix in the bucket:

- `keys/`: salts, no key. The keys come from your passphrase as for a [portable backup](backup.md#for-this-computer-or-for-another-one) (PBKDF2-HMAC-SHA-256, 600,000 iterations); everything else is sealed with AES-256-GCM.
- `p/<tag>/lease/`, `versions/`, `content/`: who has it open, the versions, and pieces of files of at most 1 MiB, named by a keyed hash of what is in them.

Whoever can read the folder sees how many profiles there are, when they change and how large the pieces are. They see no profile name, no site and no content.

The last ten versions are kept, and one a day for thirty days. Files that a provider keeps in its own trash or history stay there for as long as the provider says.

## How much is sent

Only pieces that the storage lacks. Measured with `tests/sync_second_push.ts` (Chrome 159 on Linux, 40 sites with cookies and Local Storage, ten of them with a database of about 400 KB; the data are random, so they compress badly):

| | Size of the profile | Sent |
|---|---|---|
| First time | 11.5 MB | 3.8 MB |
| After five sites were used again | 11.5 MB | 0.40 MB |
| After five others | 11.5 MB | 0.40 MB |
| Opened and closed | 11.5 MB | 0 |

A lease file of a few hundred bytes is written at each opening and closing and every four minutes in between.

## When something is wrong

- **"The storage does not accept this user name or password":** turn sync off for the profile and on again with the new password. Nothing on either side is lost.
- **Both computers have the same name:** that is fine unless one was set up from a copy of the other's Waymark folder. Then give one another name in the system's settings and restart Waymark.
- **You deleted `waymark-sync/`, or something in it:** the computers still have their copies. The next version that is sent is complete again, so open the profile on the computer you used last and close it.
- **You forgot the passphrase:** turn sync off on each computer, delete `waymark-sync/`, and turn it on with a new one.
- **Moving a profile to the trash** leaves its copy in the storage. If its last changes were not sent, the other computer sees it as in use and offers **Open it here anyway**.

## Another storage

The storage is the capability slot [`sync.storage`](plugins.md). A provider has a `manifest` (kind `storage`, with `dataEgress`) and `open(settings, secrets)`, which returns `where`, `read`, `list`, `create`, `remove` and, if the store can compare and swap, `replace` (`src/core/syncPorts.ts`). It gets sealed bytes only.
