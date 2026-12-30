# Verified installs and releases

`waymark setup` installs a downloaded source only after checking it against what the release published. A missing or wrong file is a refusal. Setup never tries another source by itself.

## What setup accepts

| Command | Source | Check |
|---|---|---|
| `waymark setup` | the source bundled in the wheel; without a bundle, the release `v<CLI version>` | bundle: pip's own record of the wheel; release: as below |
| `waymark setup --ref v0.40.2` | that GitHub release | `SHA256SUMS.txt`, `build-manifest.json`, size and SHA-256 of the archive, version inside it |
| `waymark setup --archive FILE` | a local release `.zip` or source `.tar.gz` | a `SHA256SUMS.txt` beside it that lists the file has to match |
| `waymark setup --ref main --allow-unverified` | any branch, commit or tag, as GitHub packs it | none; `.waymark-source.json` records `"verified": false` |

If a release has no checksums, `--ref` refuses it. Only use `--allow-unverified` if you can verify the source independently.

Every source also has to be at least as new as the installed app. `--allow-downgrade` replaces a newer app on purpose; an older release may not read data a newer one wrote. `scripts/rollout_windows.py stage` and `scripts/upgrade_windows.py` follow the same rule and take the same flag.

A refused setup leaves the installed app as it was.

The updaters of a machine with several instances take the checksum from the same two files, and refuse the same way
([rollout-routing.md](rollout-routing.md#the-release-folder-is-what-was-published)).

## What a release publishes

- `waymark-<version>.zip`, the wheel and the sdist.
- `build-manifest.json`: tag, full commit, test totals, the evidence list, and for each artifact its size, SHA-256, kind, platform, architecture and signature type.
- `release-evidence.md`: the evidence list for people, see below.
- `SHA256SUMS.txt`: the hashes of all of these, the manifest included. `sha256sum -c SHA256SUMS.txt` works on it.
- A GitHub build-provenance attestation for each file.

Artifacts for another operating system or architecture are ignored; setup needs exactly one that fits. On Windows a signature on an executable has to be valid, and one the manifest calls signed has to have one.

The checksums come from the same place as the archive. They catch damaged, partial, mixed-up and swapped files, not someone who can replace the whole release. The attestation covers that case:

```
gh attestation verify waymark-0.40.2.zip --repo guangxiangdebizi/waymark-browser
```

## Making and checking release files

```
python scripts/release_archive.py --release out/ --tag v0.40.2 --artifact dist/waymark_browser-0.40.2-py3-none-any.whl
python scripts/release_archive.py --check out/ --tag v0.40.2
PYTHONPATH=cli/src python -m waymark_browser.verify_release v0.40.2     # the published files, as setup sees them
```

The release workflow runs all three. The GitHub release stays a draft until the stored files pass, and goes back to a draft if the public addresses do not serve them.

Platform binaries are added with `--artifact FILE=windows/x64`. If `WAYMARK_SIGN_WINDOWS` or `WAYMARK_SIGN_MACOS` holds a command, it runs with the file as last argument before the hash is taken. Waymark ships no platform binaries yet.

## What was really run for a release

`scripts/release_evidence.py` runs the checks of `scripts/release-checks.json` and lists what they showed:

```
python scripts/release_evidence.py run build app-tests cli-tests takeover     # each runs and is recorded
python scripts/release_evidence.py run upgrade -- --from OLD_RELEASE          # what follows -- goes to the command
python scripts/release_evidence.py list --ref v0.40.2                         # or --out release-evidence.md, .json
python scripts/release_archive.py --release out/ --tag v0.40.2 --evidence .research/evidence
```

`run` starts the command itself and records commit, version, machine, command, exit code, time, test counts and the log with its
SHA-256. No one enters a result. Records and logs of several machines can lie in one folder. In the list a run counts only when

- it ran on this commit, with nothing changed or added, and no other commit was checked out meanwhile;
- its command is the one the commit's own `release-checks.json` asks for;
- its log is there, unchanged and not empty, and a test run counted at least one test;
- a check that runs what is in `dist/` ran on what a recorded build of this commit made.

Everything else is under **Not verified**, with the reason: a check that did not run on a system it is meant for, each skipped
test by name, and what no check covers (`uncovered` in `release-checks.json`). A check that failed and later passed says so.
`--release` refuses while the last run of a check failed. The records name the system and its hardware, not the computer or
the user, and the published list holds the last line and the hash of a log, not the log. That `node_modules` is what the
lockfile says is not checked; run `npm ci` first.

The release workflow records its checks on Linux only, so the list of a release says that they did not run on Windows and macOS
for this commit unless records from there are added.

## One tree for both repositories

Waymark is developed in one repository and published in another. A release is the same files squashed into one commit, and nothing is
patched on the way: `git diff <development commit> <release tag>` has to be empty. A correction found while a release is
prepared goes into the development repository first, then into the release. Anything that may not be published does not belong
in either. `top` in `scripts/release-paths.json` names all that may stand at the top of the published tree. Pull requests and the
release workflow refuse anything else (`scripts/release_tree.py`), in a pull request also what a later commit removes again.

## Before a release: upgrade the releases people have

Unit tests replace the processes; what an upgrade loses shows only with real ones. On Windows, build the new release first. Set `$OldAppFolder` to an existing installation that supports the Windows upgrade script.

```powershell
python cli/tests/upgrade_e2e.py --to . --from "$OldAppFolder"
```

First it compares the packages: `stage --deps` takes them from the release that is there. A release that needs others says in its
notes where to get them, and is checked with `--new-packages`.

It starts each old release in a folder of its own, signs an account in, makes a schedule, upgrades it with
`scripts/upgrade_windows.py` from a shell whose variables differ, and compares every setting, profile, device, schedule and key,
the exit and the sign-in; then once more after a start by `launch.cmd` alone. Two more run as the app with its window, and one
window has to be left of them. A problem somebody meets in an upgrade gets a
check here before it is fixed.
