# Windows research Chromium

This opt-in build tests a startup invariant: a browser must not use a personal
profile when its research directory is missing, invalid or replaced by policy.
It is not the default browser, a Chrome installer or a profile migration.
Normal Waymark profiles must keep using their current browser.

The [pin](pin.json) identifies the exact upstream source, inputs, resulting
source and GN settings. The [patch](research-profile.patch) runs in the Windows
browser executable before crash reporting and fast-start notification. It
checks Chrome ELF's effective directory as well as the command-line value.
Subprocesses do not need their own marker. See [WinMain](https://chromium.googlesource.com/chromium/src/+/d5259508ce2741a8a95a777bc5322901f84ffbf2/chrome/app/chrome_exe_main_win.cc)
and the [directory resolver](https://chromium.googlesource.com/chromium/src/+/d5259508ce2741a8a95a777bc5322901f84ffbf2/chrome/install_static/user_data_dir.cc).
Chromium's [BSD-style license](https://chromium.googlesource.com/chromium/src/+/d5259508ce2741a8a95a777bc5322901f84ffbf2/LICENSE)
applies to upstream source. Do not redistribute built binaries without checking
all applicable upstream and third-party notices.

## Prepare a dedicated builder

Use a disposable Windows x64 build account with no personal browser data.
Follow the [pinned Chromium Windows requirements](https://chromium.googlesource.com/chromium/src/+/d5259508ce2741a8a95a777bc5322901f84ffbf2/docs/windows_build_instructions.md):
Visual Studio 2026 with desktop C++ and ATL/MFC, Windows SDK 10.0.28000.2270,
Debugging Tools 10.0.26100.3323 or newer, Git, initialized depot_tools and
an NTFS volume. The build preflight reserves 100 GB free for generation and
compilation **after** checkout. Use a short local path without spaces.
The script does not install system components or change persistent settings.
The presence of wrappers on PATH is not sufficient: preflight checks the
default MSVC headers and libraries, SDK payload and synchronized build tools.
For a nonstandard installation set both `vs2026_install` and `GYP_MSVS_OVERRIDE_PATH`
to the VS 2026 installation directory in that session before running hooks.

From this repository, Python 3.9+ and Git can check the upstream tag and apply
the patch to a scratch copy of just the targeted file. This is not a build.

```console
python -I -B kernel/build.py check --fetch
python -I -B kernel/build.py preflight --src E:\chromium\src
```

For a first build, start in an **empty** E:\chromium in a developer Command
Prompt with initialized depot_tools first on PATH. These settings are local to
the command session. The sync fetches a full working copy and runs Chromium's
dependency hooks; it requires network access and substantial space.

```bat
set DEPOT_TOOLS_WIN_TOOLCHAIN=0
set DEPOT_TOOLS_UPDATE=0
set GIT_CONFIG_COUNT=1
set GIT_CONFIG_KEY_0=core.autocrlf
set GIT_CONFIG_VALUE_0=false
gclient config --unmanaged --name=src https://chromium.googlesource.com/chromium/src.git
gclient sync --no-history --revision src@d5259508ce2741a8a95a777bc5322901f84ffbf2
```

Use the same command session, now back at this repository's root. Stop on the
first nonzero status. Do not share the Chromium checkout between concurrent
jobs. Optional `--jobs N` controls local build parallelism.

```console
python -I -B kernel/build.py preflight --src E:\chromium\src
python -I -B kernel/build.py check --src E:\chromium\src
python -I -B kernel/build.py build --src E:\chromium\src --out E:\candidates\159.0.8154.113-run1
```

The checkout must be clean or contain only the exact applied patch. Build
leaves that patch in place. It uses a fresh GN output directory, builds the
`chrome` target locally, and stages browser files using Chromium's
[archive definition](https://chromium.googlesource.com/chromium/src/+/d5259508ce2741a8a95a777bc5322901f84ffbf2/infra/archive_config/win-archive-rel.json),
excluding installer and test programs. It checks refusal, first launch and
restart in one scratch profile before writing a receipt. Each marked start
must return a new document containing a fresh random challenge. A zero exit
code and leftover profile files cannot count as a successful restart. The
receipt binds DEPS and the GN, Siso, Clang and Rust binaries that were checked
before and after compilation. Each startup has a
two-minute hang watchdog, adjustable with `--smoke-timeout SECONDS`. A failure
leaves the checkout and build tree for diagnosis; retry with a new output
directory. Never reuse or authorize a partial output.

## Admit only a verified copy

The build's last JSON line contains the manifest location and its SHA-256.
Save that digest separately in the trusted review record. Make the candidate
read-only to the browser account. On the destination, use that independent
digest, **not** one supplied with the candidate:

```console
python -I -B kernel/build.py verify --manifest E:\candidates\159.0.8154.113-run1\waymark-build.json --sha256 TRUSTED_MANIFEST_SHA256
```

Require exit code zero and `ok: true`. Verification binds the pin, runtime files
and their contents; added files, link substitutions or a stale pin cause a
hold. It does not sign a build, audit the builder, guarantee bitwise
reproducibility or prevent a concurrent local writer from changing files
after verification. Use trusted build hosts, separately authenticated review
records and immutable runtime directories. The recorded toolchain versions
support replay, but the local SDK, compiler and dependencies remain trusted
build inputs.

Only use an isolated launcher that creates a **new** directory on a fixed local
drive, writes an empty regular file named `.waymark-research-profile` directly
inside it and passes the absolute directory as `--user-data-dir`. Do not mark
existing profiles. Use backslashes, no trailing separator, no junctions,
links, `User Data` components, policy overrides or aliases, and stay within
the resolver's MAX_PATH including the marker. Refusal exits with code 78.
The marker guards against accidents, not a malicious local user.

A receipt is not admission. Require a same-version control, an isolated
persistence and restart test, and a recovery test before any research use.
When the stable revision changes, stop using the old candidate. Re-check the
new tag, resolver, build instructions and archive list, review the patch and
update every pin and the sync command together. A missing tag, source drift,
missing build or failed validation means continue using stock Chrome. Do not
open a candidate's profile with an older binary.
