"""`waymark run`: due, start, work, close, verify, receipt, exit (#141). No process waits for the next time."""
from __future__ import annotations

import json
import os
import re
import shutil
import signal
import socket
import subprocess
import time
import uuid
from pathlib import Path

from . import app, instances, os_schedules, processes, run_files, stopping
from .client import Client, WaymarkError

DONE, FAILED, USAGE, MORE = 0, 1, 2, 8
"""Exit codes: 0 also for nothing to do and for a run that is already under way; 8 says that work is left."""

STARTING = 120.0     # seconds an app may take to answer
CLOSING = 30.0       # and to close by itself, before what is left of it is ended
MEMORY_MB = 1200     # what one instance with a few pages needs (docs/scheduled-workflows.zh-CN.md)
LONGEST = 130 * 60.0  # without --until, unless the job itself may take longer: a plan has no upper limit (#220)
AROUND = 10 * 60.0   # what the steps before and after the work may take then


class Interrupted(BaseException):
    """The computer goes down, or somebody pressed Ctrl+C: close what is open, then go."""


class Ended(Exception):
    """The run is over before a browser did the work."""

    def __init__(self, outcome: str, code: str, message: str, **more) -> None:
        super().__init__(message)
        self.facts = {"outcome": outcome, "code": code, "message": message, **more}


def duration(text: str) -> float:
    """Seconds in 50m, 90s, 1h30m; a bare number is minutes."""
    parts = re.fullmatch(r"(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?", text.strip().lower())
    seconds = float(text) * 60 if re.fullmatch(r"\d+(?:\.\d+)?", text.strip()) else sum(int(value or 0) * unit for value, unit in zip(parts.groups(), (3600, 60, 1))) if parts else 0
    if not 5 <= seconds <= 86400:
        raise SystemExit(f"--until: {text!r} is not a time between 5 seconds and 24 hours, such as 50m, 90s or 1h30m.")
    return seconds


def runs_dir() -> Path:
    return app.home() / "runs"


def ask_files(directory: Path, target: str, due: bool, data: str | None) -> dict:
    """What the files of the installation say about the target (src/app/due.ts). No browser, no window."""
    node = app.tool("node")
    if not node:
        raise SystemExit("Node.js 22.13+ is required: https://nodejs.org/")
    script = directory / "dist" / "app" / "due.js"
    if not script.exists():
        raise SystemExit(f"The Waymark app in {directory} is older than this command. Run `waymark setup`, or pass --app-dir.")
    done = subprocess.run([node, str(script), target, *(["--due"] if due else []), *(["--data", str(Path(data).expanduser().resolve())] if data else [])],
                          cwd=directory, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60, stdin=subprocess.DEVNULL)
    lines = done.stdout.strip().splitlines()
    try:
        answer = json.loads(lines[-1])
    except (IndexError, ValueError):
        raise SystemExit(f"Could not read the schedules of {directory}: {(done.stderr or done.stdout).strip()[-500:]}") from None
    if "error" in answer:
        raise WaymarkError(answer["error"], code="USAGE", data=answer)
    return answer


def recipe_of(target: str) -> dict | None:
    """A job in a file: what a schedule names, without its times."""
    path = Path(target).expanduser()
    if not (target.endswith(".json") and path.is_file()):
        return None
    try:
        job = json.loads(path.read_text(encoding="utf-8-sig"))
    except ValueError as error:
        raise WaymarkError(f"{target} is not JSON: {error}", code="USAGE") from None
    if not isinstance(job, dict) or bool(job.get("url")) == bool(job.get("module")):
        raise WaymarkError(f'{target} is no job: it needs "url" or "module", and may have "name", "script", "profile" and "limitMinutes".', code="USAGE")
    return {"name": path.stem[:80], **job}


def time_for(job: dict) -> float:
    """Seconds that a job may take from its start to its end."""
    own = job.get("minutes") or job.get("limitMinutes")
    return max(LONGEST, own * 60 + AROUND if isinstance(own, (int, float)) else 0)


class Run:
    def __init__(self, args) -> None:
        self.args = args
        began, box = time.monotonic(), duration(args.until) if args.until else None
        found = app.find_app_dir(args.app_dir)
        if not found:
            raise SystemExit("Waymark app not found. Install it with `waymark setup`, or pass --app-dir / set WAYMARK_APP_DIR.")
        self.directory = found
        self.id = uuid.uuid4().hex
        self.recipe = recipe_of(args.target)
        try:
            self.facts = ask_files(found, "" if self.recipe else args.target, args.if_due, args.data)
        except WaymarkError as error:
            # Whoever put it in the trash, with Waymark's page or another program, did not know of the entry that asks here.
            if args.if_due and error.data.get("code") == "IN_TRASH" and os_schedules.let_go(args.target):
                raise WaymarkError(f"{error} The entry that asked for it is removed too; `waymark schedules install` makes it again.", code="USAGE", data=error.data) from None
            raise
        plan = self.facts.get("plan")
        if plan and args.if_due:
            os_schedules.refresh(plan)
        self.name = plan["name"] if plan else self.recipe["name"] if self.recipe else self.facts["module"]
        # A workflow or file that ran once has a schedule from then on. Either way it is the same job, with the same lock.
        job = plan or self.recipe or {"module": self.facts["module"]}
        # A list of pages and a recipe are no single thing to name: such a schedule goes by its id.
        self.folder = runs_dir() / f"{self.facts['instance'][:12]}-{run_files.job_key(self.name, job.get('module') or job.get('url') or job['id'])}"
        self.deadline = began + (box or time_for(job))
        self.owned: processes.RunProcesses | None = None
        self.client: Client | None = None
        self.work: tuple[str, str] | None = None  # the schedule and its run, while it may still be going
        self.data_lock = run_files.Lock(runs_dir() / f"{self.facts['instance'][:12]}.lock")

    def left(self) -> float:
        return self.deadline - time.monotonic()

    def step(self, name: str, **more) -> None:
        self.receipt.write(step=name, **more)

    # ----- before
    def wait(self, what: str, ready, every: float = 1.0) -> None:
        """Every wait ends with the time box."""
        while not ready():
            if self.left() <= 0:
                raise Ended("more", "TIME_BOX", f"The time box was over while the run was {what}. Nothing was started.")
            time.sleep(min(every, max(0.05, self.left())))

    def wait_for_memory(self) -> None:
        need, free = self.args.memory, processes.free_mb()
        if free is None or free >= need:
            return
        self.step(f"waiting for {need} MB of free memory", freeMb=free)
        try:
            self.wait("waiting for memory", lambda: (processes.free_mb() or need) >= need, 3.0)
        except Ended as over:
            raise Ended("more", "HOST_STARVED", f"This computer had less than {need} MB of free memory ({processes.free_mb()} MB now) for the whole time box. Nothing was started; no page is at fault.") from over

    def connect(self) -> None:
        """Uses the Waymark that is open on this data, or starts one that nobody else will use."""
        def usable() -> bool:
            if self.data_lock.take():
                return True
            self.step("waiting for another run on the same data")
            return False
        self.wait("waiting for another run on the same data", usable)
        if config := self.facts.get("config"):  # a Waymark of its own on this data would be in the way of the updater
            self.wait("waiting for an update of Waymark to end", lambda: not instances.being_switched(Path(config).parent))
        # Whoever holds the folder now is a Waymark somebody opened, not one of a run: those hold the lock just taken.
        running = ask_files(self.directory, "" if self.recipe else self.args.target, False, self.args.data).get("running")
        if running:
            self.data_lock.free()
            self.client = Client(f"http://127.0.0.1:{running['port']}", timeout=30)
            self.step("using the Waymark that is open", instance={"reused": True, **running})
            self.wait("waiting for the open Waymark to answer", self.client.health)
            return
        self.wait_for_memory()
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            port = probe.getsockname()[1]
        command, env = self.command(port)
        # Its window comes up behind the others: nobody asked to see it.
        env["WAYMARK_ROLLOUT_BACKGROUND"] = "1"
        if self.facts.get("config"):
            env["WAYMARK_CONFIG"] = self.facts["config"]
        self.owned = processes.RunProcesses(self.id)
        self.client = Client(f"http://127.0.0.1:{port}", timeout=30)
        log = app.home() / "logs" / "run.log"
        log.parent.mkdir(parents=True, exist_ok=True)
        with open(log, "wb" if log.exists() and log.stat().st_size > 5_000_000 else "ab") as stream:
            process = self.owned.start(command, self.directory, env, stream)
        self.step("starting Waymark", instance={"reused": False, "pid": process.pid, "port": port})
        end = time.monotonic() + STARTING

        def answers() -> bool:
            if process.poll() is not None:
                raise Ended("failed", "START_FAILED", f"Waymark ended while it started (code {process.returncode}). Log: {log}")
            if time.monotonic() > end:
                raise Ended("failed", "START_FAILED", f"Waymark did not answer within {STARTING:.0f} s. Log: {log}")
            return self.client.health()
        self.wait("starting Waymark", answers, 0.3)

    def command(self, port: int) -> tuple[list, dict]:
        try:
            return app.prepare(self.directory, port)
        except app.NoDisplay:
            # A server, or a timer that runs without a session: the usual answer is a screen in memory, so it is given.
            wrapper = shutil.which("xvfb-run")
            if not wrapper:
                raise Ended("failed", "NO_DISPLAY", "This computer has no display, and xvfb-run, which gives a program one in memory, is not installed (package xvfb).") from None
            os.environ["DISPLAY"] = ":0"  # xvfb-run puts its own in place
            command, env = app.prepare(self.directory, port)
            return [wrapper, "-a", *command], env

    # ----- the work
    def begin(self) -> tuple[str, str]:
        plan = self.facts.get("plan")
        schedule = plan["id"] if plan else self.client.api("jobs", self.recipe or {"module": self.facts["module"]})["id"]
        run = self.started(schedule, bool(self.args.if_due))
        if run is None:
            raise Ended("nothing", "NOT_DUE", "Another start had already taken this time.", next=self.next_time(schedule))
        return schedule, run

    def started(self, schedule: str, due: bool) -> str | None:
        """The run that has begun, or none when only what is due should run and this is not."""
        while True:
            body = {"due": due, **({"minutes": max(0.05, self.left() / 60)} if self.args.until else {})}
            try:
                return self.client.api(f"schedules/{schedule}/run", body)["run"]
            except WaymarkError as error:
                # Another visit is on the site, or the browser is a moment from ready: the time box says how long to try.
                wait = (error.data or {}).get("retryAfterMs", 1000 if re.search(r"busy|unavailable|try again", str(error), re.I) else None)
                if wait is None:
                    raise
                if wait / 1000 >= self.left():
                    raise Ended("more", error.code or "BUSY", re.sub(r"^HTTP \d+: ", "", str(error))) from None
                time.sleep(max(0.2, wait / 1000))

    def follow(self, schedule: str, run: str) -> dict:
        """The record of the run once it has ended. The app ends it with the time box; this only makes sure."""
        lost, asked = 0, False
        while True:
            try:
                record = self.client.api(f"schedules/{schedule}/runs/{run}")
                if record["status"] != "running":
                    return record
                lost = 0
                if self.left() < -20 and not asked:
                    asked = True
                    self.client.api(f"schedules/{schedule}/stop", {})
                elif self.left() < -40:
                    raise Ended("more", "TIME_BOX", "The run did not end with its time box, so Waymark was closed under it.")
            except WaymarkError as error:
                lost += 1
                if (self.owned and self.owned.process.poll() is not None) or lost >= 5:
                    raise Ended("failed", "DIED", f"Waymark went away during the run: {error}") from None
            time.sleep(0.3 if self.left() > 0 or lost else 0.1)

    def next_time(self, schedule: str) -> str | None:
        items = self.client.api("schedules")["items"]
        return next((item.get("nextAt") for item in items if item["id"] == schedule), None)

    def outcome(self, schedule: str, record: dict) -> dict:
        code, status = record.get("code"), record["status"]
        outcome = "more" if record.get("more") or code == "STOPPED" else "done" if status == "succeeded" else "failed"
        return {"outcome": outcome, **({"code": "HOST_STARVED" if code == "ENGINE_BUSY" else code} if code else {}), "message": record["message"],
                "schedule": schedule, "scheduleRun": record["run"], "work": {"pages": record.get("pages", 0), "rows": record.get("rows")}, "next": self.next_time(schedule)}

    def chain(self, first: str) -> list[dict]:
        """What comes after this schedule, and after that, in the same Waymark: one that was started for a run leaves all
        other schedules alone, so they would wait until somebody opens one. What is left when the time box is over stays due."""
        ran: list[dict] = []
        ended = [first]
        try:
            while ended:
                before = ended.pop(0)
                for item in self.client.api("schedules")["items"]:
                    if (item.get("follows") or {}).get("schedule") != before or not item.get("enabled") or not item.get("nextAt") or self.left() <= 0:
                        continue
                    if done := self.follower(item):
                        ran.append(done)
                        ended.append(item["id"])
                        if done.get("code") == "DIED":
                            return ran
        except (WaymarkError, SystemExit, OSError, subprocess.SubprocessError) as error:
            ran.append({"outcome": "failed", "code": getattr(error, "code", None) or "ERROR", "message": f"Could not see what comes after it: {error}"})
        except (Interrupted, KeyboardInterrupt):  # what has ended before this keeps its result
            ran.append({"outcome": "more", "code": "INTERRUPTED", "message": "The run was told to stop before its end."})
        return ran

    def follower(self, item: dict) -> dict | None:
        """One of them, if it is still its turn: how it ended, for the receipt."""
        named = {"name": item["name"], "schedule": item["id"]}
        if not self.args.until:
            plan = ask_files(self.directory, item["id"], False, self.args.data).get("plan") or {}
            self.deadline = max(self.deadline, time.monotonic() + time_for(plan))
        try:
            run = self.started(item["id"], True)
            if run is None:
                return None
            self.step(f"working on \"{item['name']}\", which comes after it")
            return {**named, **self.outcome(item["id"], self.follow(item["id"], run))}
        except Ended as end:
            return {**named, **end.facts}
        except WaymarkError as error:
            return {**named, "outcome": "failed", "code": error.code or "ERROR", "message": str(error)}

    # ----- after
    def close(self) -> dict:
        """Tabs, engines and the instance close themselves; what is left of them is ended. Never raises."""
        if self.work and self.client and not self.owned:
            try:  # somebody else's Waymark stays open; the run in it does not go on
                self.client.api(f"schedules/{self.work[0]}/stop", {})
            except WaymarkError:
                pass
        if not self.owned or not self.owned.process:
            self.data_lock.free()
            return {"closed": True, "left": []}
        note: dict = {}
        try:
            self.client.headers["X-Waymark-Local-Settings"] = "1"
            self.client.timeout = 10
            self.client.api("restart/quit", {"force": True})
        except WaymarkError as error:
            note["closing"] = f"Waymark was not reachable to close itself: {error}"
        try:
            try:
                self.owned.process.stdin.close()  # which it also takes as a request to close
            except OSError:
                pass
            end = time.monotonic() + CLOSING
            while (left := self.owned.left()) and time.monotonic() < end:
                if self.owned.process.poll() is not None:
                    end = min(end, time.monotonic() + 3)  # nobody is left to close the rest
                time.sleep(0.2)
            if left:
                note["forced"] = left
                left = self.owned.end()
            self.owned.process.poll()
            stale = Path(self.facts["dataDir"]) / "waymark-userdata.lock"
            holder = json.loads(stale.read_text(encoding="utf-8")) if not left and stale.exists() else {}
            if holder and not stopping.alive(holder.get("pid")):
                stale.unlink(missing_ok=True)
            return {"closed": not left, "left": left, **note}
        except Exception as error:  # noqa: BLE001 - whatever goes wrong here must not cost the receipt
            # Listing descendants can fail while our own child is already exiting after the quit request.
            # Reap it if it exits promptly. Its exit alone cannot certify that the whole process tree closed.
            try:
                self.owned.process.wait(timeout=min(3.0, CLOSING))
            except (OSError, subprocess.TimeoutExpired):
                pass
            return {"closed": False, "left": [], **note, "closing": f"Could not check what is left: {error}"}
        finally:
            self.data_lock.free()

    def body(self) -> dict:
        wait = self.facts.get("waitMs", 0) / 1000
        if wait >= self.left():
            raise Ended("more", "SITE_PACED", f"The site it goes to was just visited and is left alone for another {wait:.0f} s, which is longer than the time box. Nothing was started.")
        if wait:
            self.step(f"waiting {wait:.0f} s for its site")
            time.sleep(wait)
        self.connect()
        schedule, run = self.work = self.begin()
        self.step("working", schedule=schedule, scheduleRun=run)
        record = self.follow(schedule, run)
        self.work = None
        result = self.outcome(schedule, record)
        if self.owned:  # one that somebody has open sees to what comes next itself
            self.step("looking for what comes after it", **result)
            if after := self.chain(schedule):
                result["followedBy"] = after
        return result

    def __call__(self) -> dict:
        """The receipt of the run. One run of a job at a time: the lock ends with this process, whatever ends it."""
        lock = run_files.Lock(self.folder / "lock")
        if not lock.take():
            other = run_files.last_receipt(self.folder) or {}
            return {"outcome": "busy", "code": "ALREADY_RUNNING", "message": f"\"{self.name}\" is already running" + (f" since {other['started']}." if other.get("started") else "."), "job": self.name}
        try:
            died = run_files.close_dead(self.folder, lambda run_id: processes.end_all(lambda: processes.left_of(run_id)))
            base = {"run": self.id, "job": self.name, "target": self.args.target, "started": run_files.now(), "until": self.args.until, **({"diedBefore": [item["run"] for item in died]} if died else {})}
            if self.args.if_due and self.facts.get("due") is False:
                # Asked every hour, this is nearly always the answer: one file, not one for every time.
                checked = {**base, "outcome": "nothing", "ended": run_files.now(), **{key: self.facts[key] for key in ("code", "message", "next") if key in self.facts}}
                run_files.write_whole(self.folder / "last-check.json", checked)
                return checked
            self.receipt = run_files.Receipt(self.folder, base)
            self.step("starting")
            result: dict = {}
            began = time.monotonic()
            try:
                result = self.body()
            except Ended as end:
                result = end.facts
            except WaymarkError as error:
                result = {"outcome": "failed", "code": error.code or "ERROR", "message": str(error)}
            except (Interrupted, KeyboardInterrupt):
                result = {"outcome": "more", "code": "INTERRUPTED", "message": "The run was told to stop before its end."}
            except (Exception, SystemExit) as error:  # noqa: BLE001 - the receipt says what it was
                result = {"outcome": "failed", "code": "ERROR", "message": f"{type(error).__name__}: {error}"}
            finally:
                self.step("closing", **result)
                closed = self.close()
                self.receipt.data.pop("step", None)
                self.receipt.write(**closed, ended=run_files.now(), seconds=round(time.monotonic() - began, 1))
            return {**self.receipt.data, "receipt": str(self.receipt.path)}
        finally:
            lock.free()


def then(command: str, receipt: dict) -> dict:
    """The next step of a chain. It gets the receipt's path, and the machine without this run's browser on it."""
    env = {**os.environ, "WAYMARK_RECEIPT": receipt["receipt"], "WAYMARK_OUTCOME": receipt["outcome"]}
    try:
        return {"command": command, "exitCode": subprocess.run(command, shell=True, env=env).returncode}
    except OSError as error:
        return {"command": command, "error": str(error)}


def exit_code(receipt: dict) -> int:
    if receipt["outcome"] in ("done", "nothing", "busy"):
        return DONE if receipt.get("closed", True) else FAILED
    return MORE if receipt["outcome"] == "more" else FAILED


def run(args) -> int:
    if args.home:
        os.environ["WAYMARK_HOME"] = args.home

    def told(*_: object) -> None:
        raise Interrupted
    before = {sign: signal.signal(sign, told) for sign in (signal.SIGTERM, getattr(signal, "SIGHUP", signal.SIGTERM), getattr(signal, "SIGBREAK", signal.SIGTERM))}
    try:
        receipt = Run(args)()
    finally:
        for sign, handler in before.items():
            signal.signal(sign, handler)
    code = exit_code(receipt)
    if args.then and receipt["outcome"] in ("done", "more") and receipt.get("closed"):
        receipt["then"] = then(args.then, receipt)
        run_files.write_whole(Path(receipt["receipt"]), {key: value for key, value in receipt.items() if key != "receipt"})
        code = code or (FAILED if receipt["then"].get("exitCode") != 0 else DONE)
    from .cli import OUTPUT, emit, wants_ascii
    OUTPUT["ascii"] = wants_ascii(args)
    emit(receipt if args.json else summary(receipt), args.json)
    return code


def summary(receipt: dict) -> str:
    word = {"done": "Done", "more": "More to do", "failed": "Failed", "nothing": "Nothing to do", "busy": "Not started"}[receipt["outcome"]]
    lines = [f"{word}: {receipt['message']}"]
    if receipt.get("work"):
        lines.append(f"Pages: {receipt['work']['pages']}. Took {receipt['seconds']} s.")
    lines += [f"After it, {done['name']}: {done['outcome']}. {done['message']}" if "name" in done else done["message"] for done in receipt.get("followedBy", [])]
    if receipt.get("diedBefore"):
        lines.append("The run before this one never recorded its end; its receipt now says died.")
    if receipt.get("next"):
        lines.append(f"Next: {receipt['next']}")
    if not receipt.get("closed", True):
        lines.append(f"Not everything closed: {receipt.get('closing') or receipt['left']}")
    if receipt.get("receipt"):
        lines.append(f"Receipt: {receipt['receipt']}")
    return "\n".join(lines)
