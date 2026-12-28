"""Describe the watch Waymark actually saved. Never infer delivery from a request to send."""
from functools import cache

from ..client import WaymarkError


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


def rule_for(recipe):
    """Only the watch's rule fields. Exclude links and arbitrary recipe inputs."""
    kind, inputs = recipe.get("id"), recipe.get("inputs") or {}
    if kind == "watch.prices":
        return price_rule(inputs)
    fields = {"watch.pages": {"heading": "section {}"}, "watch.words": {"words": "words {}", "sites": "sites {}"},
              "watch.accounts": {"times": "{} times the usual count", "pages": "pages per list {}"},
              "watch.hot-lists": {"sites": "lists {}", "words": "words {}"}}
    parts = []
    for key, label in fields.get(kind, {}).items():
        value = inputs.get(key)
        if value:
            text = ", ".join(map(str, value)) if isinstance(value, list) else str(value)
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
    rule = rule_for(recipe)
    return {"tell": tell, "alerts": alerts, **({"rule": rule} if rule else {})}


def describe_watches(client, items):
    # One lookup for the whole list, even if settings are unavailable to this caller.
    @cache
    def read():
        return destinations(client)

    return [{**item, **watch_details(item, read)} for item in items]


def saved_schedule(client, saved):
    """The write already succeeded. A missing read permission must not turn that into a failed command."""
    try:
        plan = next((p for p in client.api("schedules").get("items", []) if p["id"] == saved["id"]), None)
    except WaymarkError:
        plan = None
    if not plan:
        return {**saved, "note": "Saved. Could not verify the schedule or its alert settings."}
    keys = ("name", "enabled", "timezone", "time", "days", "interval", "nextAt")
    return {**saved, "schedule": {key: plan[key] for key in keys if key in plan},
            "resultCommand": f"waymark schedules runs {saved['id']}", **watch_details(plan, lambda: destinations(client))}
