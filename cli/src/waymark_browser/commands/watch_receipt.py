"""The end of an answer of `waymark recipes` and `waymark schedules`: what was set, whether a message can arrive, how a run
stands and the command that goes on from here. --json has it as fields, and `ending` makes lines of the same fields.

A watch is described as Waymark saved it. Delivery is never inferred from a request to send.
"""
import re
from functools import cache

from ..client import WaymarkError

ID = r"[a-fA-F0-9-]{1,36}"
CHECK_SECONDS = 60
# What `recipes data --kind` calls the readings of each strategy.
DATA_KINDS = {"watch.hot-lists": "lists", "watch.accounts": "accounts", "watch.words": "words", "watch.prices": "prices", "watch.pages": "pages"}
MANUAL = {"status": "manual", "message": "Manual runs do not send scheduled alerts."}


def destinations(client):
    """Read settings only for active watches. Keep channel names, never addresses or diagnostics."""
    try:
        settings = client.api("notifications")
        channels = settings.get("channels") if isinstance(settings, dict) else None
    except WaymarkError as error:
        if error.code == "ACCESS_DENIED":
            return {"status": "denied", "message": "Alerts requested. You lack permission to check destinations."}
        channels = None
    if not isinstance(channels, list):
        return {"status": "unknown", "message": "Alerts requested. Could not check destinations."}
    if not channels:
        return {"status": "unconfigured", "channels": [],
                "message": "No chat or phone is set up for alerts. Open Settings → Notifications in the console."}
    names = [" ".join((item.get("name") or item.get("label") or "Unnamed channel").split()) for item in channels]
    return {"status": "configured", "channels": names,
            "message": "Alerts for findings are on. Configured channels · " + ", ".join(names) + ". Delivery is unverified."}


def price_rule(inputs):
    when = inputs.get("when") or "any"
    # A schedule may store numbers as text, which the recipe converts before use.
    below, percent = inputs.get("below"), inputs.get("percent")
    try:
        threshold, change = float(below or 0), float(percent or 0)
    except (ValueError, TypeError):
        return "price rule unavailable"
    if threshold:
        stock = {"any": " or stock changes", "restock": " or back in stock"}.get(when, "")
        return f"price below {below}{stock}"
    least = f" of at least {percent}%" if change else ""
    return {"cheaper": f"price drops{least} only", "restock": "back in stock only",
            "any": f"price changes{least} or stock changes"}.get(when, str(when))


def rule_for(recipe, defaults=None):
    """Only the watch's rule fields. Exclude links and arbitrary recipe inputs. What nobody filled in counts as well."""
    kind, inputs = recipe.get("id"), {**(defaults or {}), **(recipe.get("inputs") or {})}
    if kind == "watch.prices":
        return price_rule(inputs)
    fields = {"watch.pages": {"heading": "section {}"}, "watch.words": {"words": "words {}", "sites": "sites {}"},
              "watch.accounts": {"times": "{} times the usual count", "pages": "pages per list {}"},
              "watch.hot-lists": {"sites": "lists {}", "words": "words {}"}}
    parts = []
    for key, label in fields.get(kind, {}).items():
        value = inputs.get(key)
        if value and not (key == "pages" and str(value) == "1"):
            text = ", ".join(map(str, value) if isinstance(value, list) else str(value).splitlines())
            parts.append(label.format(" ".join(text.split())))
    if kind == "watch.hot-lists" and inputs.get("posts") in (True, "true"):
        parts.append("related posts" + (f" for up to {inputs['topics']} topics" if inputs.get("topics") else ""))
    return " · ".join(parts)


def watch_details(plan, read_destinations):
    recipe, said = plan.get("recipe") or {}, plan.get("recipeSaid") or {}
    if "tell" not in said and not recipe.get("id", "").startswith("watch."):
        return {}
    tell = said.get("tell", (recipe.get("inputs") or {}).get("tell"))
    if plan.get("enabled") is False:
        alerts = {"status": "paused", "message": "Schedule paused. No scheduled alerts while paused."}
    elif tell is False:
        alerts = {"status": "disabled", "message": "Alerts for findings are off."}
    elif tell is True:
        alerts = read_destinations()
    else:
        alerts = {"status": "unknown", "message": "Could not verify the alert preference."}
    rule = rule_for(recipe, {field["key"]: field["value"] for field in said.get("set") or [] if "value" in field})
    return {"tell": tell, "alerts": alerts, **({"rule": rule} if rule else {})}


def describe_watches(client, items):
    # One lookup for the whole list, even if settings are unavailable to this caller.
    @cache
    def read():
        return destinations(client)

    return [{**item, **watch_details(item, read), **onward(item)} for item in items]


def onward(plan):
    """The command that shows what a schedule of a recipe found, or while there is nothing yet the one that begins the first reading."""
    if not plan.get("recipe"):
        return {}
    return {"resultCommand": f"waymark schedules runs {plan['id']}"} if plan.get("last") else {"firstRunCommand": f"waymark schedules run {plan['id']}"}


def recipe_run(receipt):
    """How a run of a recipe stands: where its result will be, or that nothing changed since when and where all of it is."""
    if receipt.get("status") == "running":
        return {"runKind": "recipe", "checkAfterSeconds": CHECK_SECONDS, "resultCommand": f"waymark recipes runs --run {receipt['run']}"}
    report, kind = receipt.get("report") or {}, DATA_KINDS.get((receipt.get("recipe") or {}).get("id"))
    if report.get("comparedWith") and not report.get("hits") and kind:
        return {"comparedWith": report["comparedWith"], "dataCommand": f"waymark recipes data --kind {kind}"}
    return {}


def schedule_run(plan, report, *, accepted=False):
    """The same of a run of a schedule, which has a number of its own, and once it has ended the receipt of its recipe."""
    run = report.get("run")
    if not isinstance(run, str) or not re.fullmatch(ID, run):
        return report
    if accepted or report.get("status") == "running":
        return {**report, "runKind": "schedule", "checkAfterSeconds": CHECK_SECONDS, "resultCommand": f"waymark schedules runs {plan} --run {run}"}
    if report.get("mode") == "recipe":
        result = report.get("result")
        nested = result if isinstance(result, dict) else {}
        receipt = report.get("recipeRun") or nested.get("recipeRun") or nested.get("run")
        if isinstance(receipt, str) and re.fullmatch(ID, receipt):
            return {**report, "recipeRun": receipt, "receiptCommand": f"waymark recipes runs --run {receipt}"}
    return report


def grant_line(plan):
    """How far a schedule may go by itself, and with what."""
    grant = (plan.get("recipe") or {}).get("grant")
    if not grant:
        return {}
    covers = grant.get("covers", "any")
    return {"grant": {"effect": grant["effect"], "covers": covers, "message": f"It may {grant['effect']} at its times, " + (
        "with the inputs and the account you saw. What an agent changes later waits for you." if covers == "content" else "with whatever is put in.")}}


def ending(answer, clock=str):
    """The lines for what `answer` has of these fields, in the order somebody asks; none where there is nothing to say."""
    lines = []
    if answer.get("about"):
        lines.append("Of: " + ", ".join(answer["about"][:5]) + (f" and {len(answer['about']) - 5} more" if len(answer["about"]) > 5 else ""))
    if answer.get("rule"):
        lines.append(f"Watch for {answer['rule']}")
    for field in answer.get("set") or []:
        text = " ".join(field.get("value", "").split())
        lines.append(f"{field['name']}: " + (text if len(text) <= 120 else text[:119] + "…") if "value" in field else f"{field['name']}: set, not shown")
    if answer.get("grant"):
        lines.append(answer["grant"]["message"])
    if answer.get("checkAfterSeconds"):
        lines.append(f"It goes on in Waymark. Look again in a minute: {answer['resultCommand']}")
    if answer.get("comparedWith"):
        lines.append(f"Compared with the reading of {clock(answer['comparedWith'])}. All readings: {answer['dataCommand']}")
    if answer.get("firstRunCommand"):
        lines.append(f"First reading: at that time, or now with: {answer['firstRunCommand']}")
    if answer.get("schedule") and answer.get("resultCommand"):
        lines.append(f"What it finds: {answer['resultCommand']}")
    if answer.get("alerts"):
        lines.append(answer["alerts"]["message"])
    return lines


def saved_schedule(client, saved):
    """The write already succeeded. A missing read permission must not turn that into a failed command."""
    try:
        plan = next((p for p in client.api("schedules").get("items", []) if p["id"] == saved["id"]), None)
    except WaymarkError:
        plan = None
    if not plan:
        return {**saved, "note": "Saved. Could not verify the schedule or its alert settings."}
    keys, said = ("name", "enabled", "timezone", "time", "days", "interval", "said", "nextAt"), plan.get("recipeSaid") or {}
    watch = watch_details(plan, lambda: destinations(client))
    # A watch says what it is about and by which rule. Everything else says what was filled in.
    given = {key: said[key] for key in ("about", *(() if watch else ("set",))) if said.get(key)}
    return {**saved, "schedule": {key: plan[key] for key in keys if key in plan}, **given, **grant_line(plan), **onward(plan),
            "resultCommand": f"waymark schedules runs {saved['id']}", **watch}
