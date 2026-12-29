"""CLI transport for the same local schedule API as the cockpit."""
import json
import re
import subprocess
from pathlib import Path
from urllib.parse import urlencode
from .. import app, os_schedules
from ..cli_input import json_source
from ..client import WaymarkError
from .watch_receipt import ID, MANUAL, describe_watches, saved_schedule, schedule_run

TIMES = ("time", "days", "interval", "once", "after", "arrives")


def os_entries(args):
    """Schedules that the operating system starts. Needs no running Waymark."""
    if args.operation == "install":
        return os_schedules.install(args.id, args.app_dir, args.until, args.data)
    if args.operation == "installed":
        return {"entries": os_schedules.installed()}
    if args.all == bool(args.id):
        raise SystemExit("schedules uninstall: name one schedule, or --all")
    return {"uninstalled": os_schedules.uninstall(None if args.all else args.id)}


WAYS = {"inTurn": "In turn, oldest first", "recent": "Daily, 4.5 h after an entry", "rateAge2": "Rate x age^2 (used)"}


def replay(args):
    """Runs src/app/replay.ts of the installed app. Needs no running Waymark."""
    directory = app.find_app_dir(args.app_dir)
    if not directory:
        raise SystemExit("Waymark app not found. Install it with `waymark setup`, or pass --app-dir / set WAYMARK_APP_DIR.")
    file = Path(args.file).expanduser().resolve() if args.file else directory / "examples" / "adaptive-replay.json"
    done = subprocess.run([app.tool("node") or "node", str(directory / "dist" / "app" / "replay.js"), str(file), *([str(args.visits)] if args.visits else [])],
                          cwd=directory, capture_output=True, text=True, encoding="utf-8", timeout=120)
    try:
        found = json.loads(done.stdout.strip().splitlines()[-1])
    except (IndexError, ValueError):
        raise WaymarkError(f"The replay gave no answer: {done.stderr.strip()[-500:]}", code="ERROR") from None
    if "error" in found:
        raise WaymarkError(f"{file.name}: {found['error']}", code="USAGE")
    if args.json:
        return found
    rows = [f"{'':30}{'visits':>8}{'mean delay':>12}{'within 24 h':>13}{'useful':>8}{'longest age':>13}"]
    rows += [f"{WAYS[way['way']]:30}{way['visits']:>8}{way['meanDelayHours']:>10.1f} h{way['seenWithin24h']:>12.0%} {way['usefulVisits']:>7.0%}{way['longestAgeDays']:>11.1f} d" for way in found["ways"]]
    return "\n".join(rows)


def when(client, args):
    """What a sentence was taken to mean, or as an error why it was not taken, with two that would be."""
    answer = client.api("schedules/when", {key: value for key, value in (("text", args.text), ("timezone", args.timezone), ("id", args.id)) if value})
    problem = answer.get("problem")
    if problem:
        raise WaymarkError(f"{problem['message']} Try: {'; or: '.join(problem['examples'])}.", code=problem["code"], data=problem)
    return answer


def plan_of(args):
    """The plan from the file, with the time that was said beside it. An edit of nothing but the time needs no file."""
    if args.operation == "edit" and not args.file:
        if not args.when:
            raise SystemExit("schedules edit: give --when for another time, or --file with the whole plan and --revision")
        return {"when": args.when, **({"revision": args.revision} if args.revision else {})}
    plan = json_source(None, args.file, "schedule")
    if not isinstance(plan, dict):
        raise SystemExit("schedule must be a JSON object")
    if args.when:
        plan = {**{key: value for key, value in plan.items() if key not in TIMES}, "when": args.when}
    if args.operation == "edit":
        if not args.revision:
            raise SystemExit("schedules edit: --file replaces the whole plan, so it needs --revision from `waymark schedules list`")
        plan["revision"] = args.revision
    return plan


def schedules(client, args):
    op = args.operation
    if op == "when":
        return when(client, args)
    if op == "list":
        found, known = client.api("schedules"), os_schedules.entries()
        if "items" in found:
            found = {**found, "items": describe_watches(client, found["items"])}
        for item in found.get("items", []):
            if item["id"] in known:
                item["startedBy"] = known[item["id"]]["system"]
        return found
    if op == "pace":
        query = {key: value for key, value in (("profile", args.profile), ("sites", ",".join(args.sites))) if value}
        return client.api("pacing" + ("?" + urlencode(query) if query else ""))
    if op == "tracks":
        return client.api("tracks")
    if op == "pool":
        return client.api("tracks/pool", {"pool": json_source(None, args.file, "pool"), "enable": args.enable})
    if op == "track":
        return client.api("tracks", {"cohort": args.cohort, "metric": args.metric, "take": args.take})
    path = "schedules"
    if op != "create":
        if not re.fullmatch(ID, args.id):
            raise SystemExit("invalid schedule id")
        if op == "results":
            return client.api(f"tracks/{args.id}?round={args.round}")
        path += "/" + args.id
    if op in ("create", "edit"):
        plan = plan_of(args)
        saved = client.api(path, plan)
        return saved_schedule(client, saved) if plan.get("recipe") else saved
    if op == "runs":
        if args.run is not None and not re.fullmatch(ID, args.run):
            raise SystemExit("invalid run id")
        if args.format:
            return client.call("schedules", {"action": "runs", "id": args.id, "format": args.format} if args.run is None
                               else {"action": "run_result", "id": args.id, "run": args.run, "format": args.format})
        if args.run is None:
            found = client.api(path + "/runs")
            if "runs" in found:
                return {**found, "runs": [schedule_run(args.id, run) for run in found["runs"]]}
            return found
        return schedule_run(args.id, client.api(path + "/runs/" + args.run))
    if op in ("enable", "disable"):
        done = client.api(path + "/enabled", {"enabled": op == "enable"})
        return saved_schedule(client, done) if op == "enable" else done
    if op == "review":
        return client.api(path + "/review", {"run": args.run_id, "decision": args.decision})
    done = client.api(path + "/" + op, {})
    if op == "restore":
        return saved_schedule(client, done)
    if op == "run":
        return schedule_run(args.id, {**done, "alerts": MANUAL}, accepted=True) if done.get("run") else done
    if op == "remove" and args.id in os_schedules.entries():
        os_schedules.uninstall(args.id)  # it would ask every hour for a schedule that is gone
    return done
