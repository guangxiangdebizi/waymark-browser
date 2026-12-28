"""What was really run for a release, and what was not (#118).

    python scripts/release_evidence.py run app-tests cli-tests                     # runs them and records each run
    python scripts/release_evidence.py run upgrade -- --from OLD_RELEASE           # what follows -- is added to the command
    python scripts/release_evidence.py list --ref v0.40.2 --out release-evidence.md

`run` starts the command of release-checks.json itself and writes one record per run: commit, version, machine, command, exit
code, time, test counts, and the log with its SHA-256. `list` makes the evidence list of one commit from such records, also
from several machines' records in one folder. It counts a run only if it was of this commit, without uncommitted changes, with
the command the list has now, on a dist/ that a recorded build of the commit made, and if its log is there unchanged and not
empty. Everything else is under "Not verified" with the reason: checks that never ran, tests that were skipped, and what no
check covers. Nobody writes a result by hand. That node_modules is what the lockfile says is up to whoever runs it (npm ci).

A record names the system and its hardware, not the computer or the user.
"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import sys
import time
import xml.etree.ElementTree as ElementTree

ROOT = Path(__file__).resolve().parents[1]
CHECKS = Path(__file__).with_name("release-checks.json")
FOLDER = ROOT / ".research" / "evidence"
SYSTEMS = {"win32": "windows", "darwin": "macos", "linux": "linux"}
NAMES = {"windows": "Windows", "macos": "macOS", "linux": "Linux", "any": "any system"}
ARCHITECTURES = {"amd64": "x64", "x86_64": "x64", "aarch64": "arm64"}
ESCAPES = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")


def load_checks(path: Path = CHECKS) -> dict:
    data = json.loads(path.read_text(encoding="utf-8"))
    ids = [check["id"] for check in data["checks"]]
    if len(set(ids)) != len(ids) or not all(re.fullmatch(r"[a-z][a-z-]*", item) for item in ids):
        raise ValueError(f"{path.name}: every check needs an id of its own, in small letters")
    return data


# ---------------------------------------------------------------- one run
def git(*words: str, repo: Path = ROOT) -> str:
    return subprocess.check_output(["git", "-C", str(repo), *words], text=True, encoding="utf-8").rstrip()


def tree(repo: Path) -> dict:
    """The commit that is checked out, and what differs from it. A new file counts: a test run may pick it up."""
    changed = [line[3:] for line in git("-c", "core.quotepath=off", "status", "--porcelain", repo=repo).splitlines()]
    return {"commit": git("rev-parse", "HEAD", repo=repo), "changed": changed}


def built(repo: Path) -> str | None:
    """One hash over dist/. It is not in the repository, so a clean tree says nothing about it."""
    files = sorted(path for path in (repo / "dist").rglob("*") if path.is_file())
    digest = hashlib.sha256()
    for path in files:
        digest.update(f"{path.relative_to(repo).as_posix()} {hashlib.sha256(path.read_bytes()).hexdigest()}\n".encode())
    return digest.hexdigest() if files else None


def _version_of(command: list[str]) -> str | None:
    try:
        return subprocess.check_output([shutil.which(command[0]) or command[0], *command[1:]], text=True, timeout=30).strip().lstrip("v")
    except (OSError, subprocess.SubprocessError):
        return None


def _memory() -> int | None:
    try:
        if sys.platform == "win32":
            import ctypes

            class Status(ctypes.Structure):
                _fields_ = [("length", ctypes.c_ulong), ("load", ctypes.c_ulong), *((name, ctypes.c_ulonglong) for name in ("total", "free", "pages", "freePages", "virtual", "freeVirtual", "extended"))]
            status = Status(length=ctypes.sizeof(Status))
            ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status))
            size = status.total
        else:
            size = os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES")
        return round(size / 2**30) or None
    except (AttributeError, OSError, ValueError):
        return None


def machine() -> dict:
    kind = platform.machine().lower()
    return {"system": SYSTEMS.get(sys.platform, sys.platform), "release": f"{platform.system()} {platform.release()} {platform.version()}"[:120], "arch": ARCHITECTURES.get(kind, kind),
            "processors": os.cpu_count(), "memoryGiB": _memory(), "node": _version_of(["node", "--version"]), "python": platform.python_version()}


def plain(text: str, repo: Path) -> str:
    """Without colours, and without the names of folders that say whose computer it was."""
    for folder, name in ((repo, "."), (Path.home(), "~")):
        for form in {str(folder), folder.as_posix(), str(folder).replace("\\", "\\\\")}:
            text = re.sub(re.escape(form), lambda _: name, text, flags=re.I if os.name == "nt" else 0)
    return ESCAPES.sub("", text)


def count(report: Path) -> dict | None:
    """What a JUnit report says, None without one that can be read. Skipped tests are named: they show nothing."""
    try:
        cases = list(ElementTree.parse(report).getroot().iter("testcase"))
    except (OSError, ElementTree.ParseError):
        return None
    failed = [case for case in cases if case.find("failure") is not None or case.find("error") is not None]
    skipped = [case for case in cases if case.find("skipped") is not None]
    name = lambda case: ": ".join(part for part in (case.get("classname") if case.get("classname") != "test" else "", case.get("name")) if part)
    return {"total": len(cases), "passed": len(cases) - len(failed) - len(skipped), "failed": [name(case) for case in failed], "skipped": [name(case) for case in skipped]}


def _tee(command: list[str], repo: Path, log: Path, echo) -> int:
    env = {**os.environ, "PYTHONPATH": str(repo / "cli" / "src"), "PYTHONUTF8": "1", "PYTHONUNBUFFERED": "1"}
    with log.open("wb") as output, subprocess.Popen([shutil.which(command[0]) or command[0], *command[1:]], cwd=repo, env=env, stdin=subprocess.DEVNULL,
                                                    stdout=subprocess.PIPE, stderr=subprocess.STDOUT) as process:
        for block in iter(lambda: process.stdout.read1(65536), b""):
            output.write(block)
            echo(block)
    return process.returncode


def _console(block: bytes) -> None:
    sys.stdout.buffer.write(block)
    sys.stdout.buffer.flush()


def run(check: dict, folder: Path, extra: list[str], repo: Path = ROOT, echo=_console) -> dict:
    """Run one check and record it. Every run is kept, so that one that failed first stays visible."""
    if check.get("needs") and check["needs"] not in extra:
        raise SystemExit(f"{check['id']} needs {check['needs']}: put it after --")
    folder.mkdir(parents=True, exist_ok=True)
    where = machine()
    base = f"{check['id']}.{where['system']}-{where['arch']}"
    number = 1 + max((int(path.stem.rsplit(".", 1)[1]) for path in folder.glob(f"{base}.*.json")), default=0)
    log, report = (folder / f"{base}.{number}{ending}" for ending in (".log", ".xml"))
    report.unlink(missing_ok=True)
    words = {"{python}": sys.executable, "{report}": str(report)}
    command = [re.sub(r"\{python\}|\{report\}", lambda found: words[found.group()], word) for word in check["command"]] + extra
    before, uses = tree(repo), built(repo) if check.get("dist") == "uses" else None
    started, clock = datetime.now(timezone.utc), time.monotonic()
    code = _tee(command, repo, log, echo)
    seconds, after = round(time.monotonic() - clock, 1), tree(repo)
    raw = log.read_bytes()
    lines = [line.rstrip() for line in plain(raw.decode("utf-8", "replace"), repo).splitlines() if line.strip()]
    record = {
        "format": 1, "check": check["id"], "command": check["command"], "extra": [plain(word, repo) for word in extra], "commit": before["commit"],
        "version": json.loads((repo / "package.json").read_text(encoding="utf-8"))["version"], "changed": before["changed"], "moved": after["commit"] != before["commit"], "dist": built(repo) if check.get("dist") == "makes" else uses, "machine": where,
        "ci": os.environ.get("GITHUB_RUN_ID") and f"{os.environ.get('GITHUB_SERVER_URL')}/{os.environ.get('GITHUB_REPOSITORY')}/actions/runs/{os.environ['GITHUB_RUN_ID']}",
        "startedAt": started.strftime("%Y-%m-%dT%H:%M:%SZ"), "seconds": seconds, "exit": code, "tests": count(report) if check.get("report") else None,
        "log": {"file": log.name, "sha256": hashlib.sha256(raw).hexdigest(), "lines": len(lines), "last": [line[:300] for line in lines[-3:]]},
    }
    log.with_suffix(".json").write_text(json.dumps(record, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return record


# ---------------------------------------------------------------- the list
def load_records(folder: Path) -> list[dict]:
    records = []
    for path in sorted(folder.glob("*.json")):
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if isinstance(data, dict) and data.get("format") == 1 and isinstance(data.get("log"), dict):
            records.append({**data, "folder": folder, "number": int(path.stem.rsplit(".", 1)[1])})
    return sorted(records, key=lambda record: (record["startedAt"], record["number"]))


def without_value(record: dict, check: dict, commit: str, builds: set) -> str | None:
    """Why this run says nothing about the commit; None when it does."""
    if record["commit"] != commit:
        return f"it ran on commit {record['commit'][:12]}, not on this one"
    if record["moved"]:
        return "another commit was checked out while it ran"
    if record["changed"]:
        return f"{len(record['changed'])} files differed from the commit when it ran, such as {record['changed'][0]}"
    if record["command"] != check["command"] or check.get("needs") and check["needs"] not in record["extra"]:
        return "it ran another command than the one that is asked for now"
    log = record["folder"] / Path(record["log"]["file"]).name
    if not log.is_file():
        return "its log is gone"
    raw = log.read_bytes()
    if hashlib.sha256(raw).hexdigest() != record["log"]["sha256"]:
        return "its log was changed after the run"
    if not raw.strip():
        return "it printed nothing"
    if check.get("report") and not (record["tests"] or {}).get("total"):
        return "no test was counted"
    if check.get("dist") == "uses" and (record["machine"]["system"], record["dist"]) not in builds:
        return "no recorded build of this commit made the dist/ it ran on"
    return None


def collect(folder: Path, commit: str, version: str, checks: dict) -> dict:
    """The evidence list of one commit: {verified, failed, not_verified}."""
    records = load_records(folder)
    verified, failed, missing = [], [], []
    makers = {check["id"]: check for check in checks["checks"] if check.get("dist") == "makes"}
    builds = {(record["machine"]["system"], record["dist"]) for record in records if record["check"] in makers and record["exit"] == 0 and without_value(record, makers[record["check"]], commit, set()) is None}
    for check in checks["checks"]:
        runs = [record for record in records if record["check"] == check["id"]]
        ran = sorted({record["machine"]["system"] for record in runs})
        asked = [] if check["on"] == ["any"] else check["on"]
        if not asked and all(without_value(record, check, commit, builds) for record in runs):
            missing.append({"check": check["id"], "system": "any", "title": check["title"], "reason": without_value(runs[-1], check, commit, builds) if runs else "it did not run"})
        for system in [*asked, *(name for name in ran if name not in asked)]:
            here = [record for record in runs if record["machine"]["system"] == system]
            reasons = [without_value(record, check, commit, builds) for record in here]
            good = [record for record, reason in zip(here, reasons) if reason is None]
            if not good:
                if system in asked:
                    missing.append({"check": check["id"], "system": system, "title": check["title"], "reason": reasons[-1] if reasons else "it did not run there"})
                continue
            last = good[-1]
            passed = last["exit"] == 0 and not (last["tests"] or {}).get("failed")
            row = {"check": check["id"], "title": check["title"], "system": system, "machine": last["machine"], "command": " ".join([*last["command"], *last["extra"]]), "exit": last["exit"],
                   "seconds": last["seconds"], "startedAt": last["startedAt"], "tests": last["tests"], "says": last["log"]["last"][-1], "log": {"file": last["log"]["file"], "sha256": last["log"]["sha256"]},
                   **({"ci": last["ci"]} if last.get("ci") else {}), "failedBefore": sum(record["exit"] != 0 for record in good[:-1])}
            (verified if passed else failed).append(row)
            missing += [{"check": check["id"], "system": system, "title": name, "reason": "skipped"} for name in (last["tests"] or {}).get("skipped", [])]
    missing += [{"check": None, "system": None, "title": line, "reason": "no check covers it"} for line in checks["uncovered"]]
    return {"format": 1, "commit": commit, "version": version, "verified": verified, "failed": failed, "not_verified": missing}


def totals(evidence: dict) -> dict | None:
    """The test counts of a release for its build manifest, from the runs that count."""
    runs = [item["tests"] for item in [*evidence["verified"], *evidence["failed"]] if item["tests"]]
    return {"total": sum(run["total"] for run in runs), "failed": sum(len(run["failed"]) for run in runs), "skipped": sum(len(run["skipped"]) for run in runs), "passed": sum(run["passed"] for run in runs)} if runs else None


def _tests(row: dict) -> str:
    tests = row["tests"]
    return f"{tests['passed']} of {tests['total']} tests passed" + (f", {len(tests['failed'])} failed" if tests["failed"] else "") + (f", {len(tests['skipped'])} skipped" if tests["skipped"] else "") if tests else row["says"]


def _cell(text: str) -> str:
    return " ".join(str(text).replace("|", "\\|").replace("`", "'").split())


def markdown(evidence: dict) -> str:
    """The same for people. Every number in it comes from a record."""
    row = lambda item: (f"| {_cell(item['title'])} | {NAMES.get(item['system'], item['system'])} | `{_cell(item['command'])}` | exit {item['exit']}: {_cell(_tests(item))[:200]}"
                        + (f"; {item['failedBefore']} earlier runs failed" if item["failedBefore"] else "") + f" | {item['seconds']:g} s, {item['startedAt'][:16].replace('T', ' ')} | `{item['log']['sha256'][:12]}` |")
    head = ["| Check | System | Command | Result | Time | Log |", "|---|---|---|---|---|---|"]
    lines = [f"# Evidence for Waymark {evidence['version']}", "", f"Commit `{evidence['commit']}`. Made by `scripts/release_evidence.py` from the records of the runs; a check without one is under \"Not verified\". "
             "The last column begins the SHA-256 of the log.", "", "## Ran and passed", ""]
    lines += [*head, *map(row, evidence["verified"])] if evidence["verified"] else ["Nothing."]
    if evidence["failed"]:
        lines += ["", "## Ran and failed", "", *head, *map(row, evidence["failed"])]
        lines += [f"- {_cell(name)}" for item in evidence["failed"] for name in (item["tests"] or {}).get("failed", [])]
    machines = {json.dumps(item["machine"], sort_keys=True): item["machine"] for item in [*evidence["verified"], *evidence["failed"]]}
    if machines:
        lines += ["", "## Machines", ""]
        lines += [f"- {_cell(item['release'])}, {item['arch']}, {item['processors']} processors" + (f", {item['memoryGiB']} GiB" if item["memoryGiB"] else "") + f", Node.js {item['node']}, Python {item['python']}" for item in machines.values()]
    lines += ["", "## Not verified", ""]
    lines += [f"- {_cell(item['title'])}" + (f" ({NAMES.get(item['system'], item['system'])}, `{item['check']}`): {item['reason']}" if item["check"] else "") for item in evidence["not_verified"]]
    return "\n".join(lines) + "\n"


def of_commit(folder: Path, ref: str, repo: Path = ROOT) -> dict:
    """The evidence list of a commit in this repository, by the list of checks that this commit has."""
    commit = git("rev-parse", "--verify", f"{ref}^{{commit}}", repo=repo)
    if CHECKS.name not in git("ls-tree", "--name-only", commit, "scripts/", repo=repo):
        raise SystemExit(f"{ref} ({commit[:12]}) has no scripts/{CHECKS.name}, so nothing says what it should have been checked with")
    show = lambda name: json.loads(git("show", f"{commit}:{name}", repo=repo))
    return collect(folder, commit, show("package.json")["version"], show(f"scripts/{CHECKS.name}"))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    actions = parser.add_subparsers(dest="action", required=True)
    runner = actions.add_parser("run", help="run checks and record what they did")
    runner.add_argument("ids", nargs="+", metavar="CHECK", help=", ".join(check["id"] for check in load_checks()["checks"]))
    lister = actions.add_parser("list", help="the evidence list of one commit")
    lister.add_argument("--ref", default="HEAD")
    lister.add_argument("--out", type=Path, help="write it here (.md or .json) instead of printing it")
    for item in (runner, lister):
        item.add_argument("--into" if item is runner else "--from", dest="folder", type=Path, default=FOLDER, help=f"folder of the records (default {FOLDER.relative_to(ROOT).as_posix()})")
    argv = sys.argv[1:] if argv is None else argv
    cut = argv.index("--") if "--" in argv else len(argv)
    opts, extra = parser.parse_args(argv[:cut]), argv[cut + 1:]
    if opts.action == "run":
        known = {check["id"]: check for check in load_checks()["checks"]}
        wrong = [name for name in opts.ids if name not in known]
        if wrong or extra and len(opts.ids) > 1:
            parser.error(f"no such check: {', '.join(wrong)}. There are {', '.join(known)}" if wrong else "what follows -- is for one check")
        records = [run(known[name], opts.folder, extra) for name in opts.ids]
        for record in records:
            print(f"{record['check']}: exit {record['exit']} in {record['seconds']:g} s, {_tests({**record, 'says': (record['log']['last'] or ['no output'])[-1]}).rstrip('.')}; recorded in {opts.folder}"
                  + (f". It counts for no release: {len(record['changed'])} files differ from the commit" if record["changed"] else ""))
        return int(any(record["exit"] for record in records))
    evidence = of_commit(opts.folder, opts.ref)
    text = json.dumps(evidence, indent=2, ensure_ascii=False) + "\n" if opts.out and opts.out.suffix == ".json" else markdown(evidence)
    if opts.out:
        opts.out.write_text(text, encoding="utf-8", newline="\n")
        print(f"{opts.out}: {len(evidence['verified'])} passed, {len(evidence['failed'])} failed, {len(evidence['not_verified'])} not verified")
    else:
        sys.stdout.buffer.write(text.encode("utf-8"))
    return int(bool(evidence["failed"]))


if __name__ == "__main__":
    raise SystemExit(main())
