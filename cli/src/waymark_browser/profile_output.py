"""Render named profiles and their observed network routes."""
from __future__ import annotations

import json


CLOSED = "REJECT"  # what the pool points a profile at that has no node


def show_profiles(profiles: list, settings: dict | None = None) -> str:
    if not profiles:
        return "\n".join(["No profiles.", *_settings(settings)])
    width = max(len(item.get("name", "")) for item in profiles) + 2
    indent = ' ' * width
    lines = []
    for item in profiles:
        label = f" ({item['label']})" if item.get("label") and item.get("label") != item.get("name") else ""
        tabs = item.get("tabs", 0)
        engine = f" [{item['engine']}]" if item.get("engine") else ""
        if item.get("browserMode"):
            engine += f" (mode: {item['browserMode']})"
        lines.append(f"{item.get('name', '?'):<{width}}{tabs} tab{'' if tabs == 1 else 's'}{label}{engine}")
        node = "" if not item.get("poolNode") else " (no node now; it gets one when it opens a page)" if item["poolNode"] == CLOSED else f" ({item['poolNode']})"
        lines.append(f"{indent}network: {item.get('proxy')}{node}")
        if shared := item.get("sharedExit"):
            lines.append(f"{indent}same exit as: {', '.join(shared.get('with') or [])} - {_shared(shared)}")
        if pool := item.get("pool"):
            lines.extend(f"{indent}{line}" for line in _pool_diagnostics(pool))
        if identity := item.get("identity"):
            lines.append(f"{indent}identity: {_identity(identity)} · geo {item.get('geoAlignment', 'unverified')}")
        if warning := item.get("signInWarning"):
            lines.append(f"{indent}sign-ins: {warning}")
        if route := item.get("observedRoute"):
            lines.append(f"{indent}observed route: {_observed(route)}")
        if (node := item.get("nodeExit")) and node.get("node") != CLOSED:
            lines.append(f"{indent}node: {_node_exit(node)}")
        if persona := item.get("persona"):
            lines.append(f"{indent}persona: {persona.get('visitorId', '')[:12]} · {persona.get('os')} · {persona.get('screen')} · {persona.get('timezone')} ({persona.get('locale')})")
        if device := item.get("device"):
            changed = f" · new device: {device['changed']}" if device.get("changed") else ""
            lines.append(f"{indent}device: {device.get('gpu')} · {device.get('screen')} · {device.get('cores')} cores · {device.get('memoryGb')} GB · no. {device.get('generation')}{changed}")
        if pending := item.get("settingsPending"):
            when = "at a restart" if pending.get("appliesWhen") == "restart" else "when its tabs are closed"
            lines.append(f"{indent}changed in the settings file: {', '.join(pending.get('changed') or [])}; applies {when}{_next_geo(pending.get('nextGeo'))}")
        if following := item.get("nextGeo"):
            lines.append(f"{indent}next start:{_next_geo(following)[1:]}")
        if egress := item.get("egress"):
            countries = egress.get("countries") or {}
            domestic = _exit(egress.get("domestic"), countries.get("domestic"))
            international = _exit(egress.get("international"), countries.get("international"))
            mismatch = " [different exits]" if egress.get("mismatch") else ""
            lines.append(f"{indent}egress: China {domestic} | International {international}{mismatch}")
            if dns := egress.get("dns"):
                lines.append(f"{indent}DNS: {_dns(dns)}")
        if action := item.get("driftAction"):
            lines.append(f"{indent}geo drift: {action}")
        if tun := item.get("systemTun"):
            lines.append(f"{indent}system TUN: {', '.join(tun)}; direct traffic follows system routing")
        lines.append(f"{indent}data: {item.get('dir')}")
    lines.extend(_settings(settings))
    lines.append("Open a tab in a profile: waymark open URL --profile NAME. Make one: waymark profiles --create NAME (docs/profiles.md).")
    return "\n".join(lines)


def _shared(shared: dict) -> str:
    """What several profiles behind one exit have in common (#137)."""
    how = "seen from one address" if shared.get("measured") else "on one route"
    over = "; more than network.maxProfilesPerExit allows for a new profile, these go on working" if shared.get("overLimit") else ""
    return f"{how}, so they share a site's limits and pauses{over}"


def _next_geo(geo: dict | None) -> str:
    return f", {geo.get('timezone')} ({geo.get('locale')})" if geo else ""


def _dns(dns: dict) -> str:
    """Who looks up names for a proxied profile, against the country its traffic leaves from (#60)."""
    where = f"{dns.get('resolver')}" + (f" ({dns['country']})" if dns.get("country") else "")
    if dns.get("status") == "match":
        return f"looked up at the exit, {where}"
    if dns.get("status") == "mismatch":
        return f"looked up by {where}, not in the country the traffic leaves from - a local or public resolver answers"
    return f"looked up by {where}; its country could not be compared"


def _observed(route: dict) -> str:
    """Where the last egress probe saw an explicitly selected country's traffic leave (issue #53); the selection stays."""
    configured, status = route.get("configured"), route.get("status")
    countries = route.get("countries") or {}
    if status == "match":
        return f"{route.get('observed')}, as configured"
    if status == "mismatch":
        return f"{route.get('observed')}, configured {configured} - traffic leaves elsewhere; check the route (the geo selection is kept)"
    if status == "split":
        return f"split (China {countries.get('domestic')} | International {countries.get('international')}), configured {configured} - which side sites see is unknown"
    return f"unknown (no probe named a country), configured {configured}"


def _node_exit(node: dict) -> str:
    """What the provider calls a pool node's country, and where the node was measured to leave (#179)."""
    label, measured = node.get("label"), node.get("measured")
    if node.get("status") == "mismatch":
        return f"{node.get('node')} is labelled {label} but leaves in {measured} - the profile follows {measured} from its next start"
    if node.get("status") == "match":
        return f"{node.get('node')} leaves in {measured}, as labelled"
    return f"{node.get('node')}" + (f" leaves in {measured}" if measured else f" is labelled {label}; its exit has not been measured yet" if label else "")


def _settings(settings: dict | None) -> list:
    """Which settings files were read and which one --configure writes (issue #55): paths and names only."""
    if not settings:
        return []
    created = "" if settings.get("writeTargetExists") else " (created on the first change)"
    lines = [f"Settings: profiles --configure writes {settings.get('writeTarget')}{created}"]
    layers = settings.get("layers") or []
    if len(layers) > 1 or (layers and layers[0].get("file") != settings.get("writeTarget")):
        lines.append("  read at startup, later wins per profile name: " + " -> ".join(layer.get("file", "?") for layer in layers))
    if error := settings.get("reloadError"):
        lines.append(f"  the last edit was not applied: {error}")
    lines.extend(f"  no effect: {problem}" for problem in settings.get("problems") or [])
    for item in settings.get("shadowed") or []:
        lines.append(f"  profile {item.get('profile')} in {item.get('file')} is replaced by {item.get('by')}")
    return lines


def _identity(identity: dict) -> str:
    """What the profile presented in this run (issue #15): mode and reason, and whether an engine applied it."""
    mode = identity.get("mode", "?")
    if identity.get("applied"):
        chrome = f" Chrome {identity['engineChrome']}" if identity.get("engineChrome") else ""
        return f"{mode} ({identity.get('reason')}) · applied on {identity.get('engine')}{chrome} at {identity.get('lastAppliedAt')}"
    state = "not launched" if identity.get("reason") == "not-launched" else "not applied"
    return f"{mode} ({identity.get('decision', identity.get('reason'))}) · {state} [{identity.get('engine')}]"


def _exit(address, country) -> str:
    if not address:
        return "unavailable"
    return f"{address} ({country})" if country else address


def _ms(value) -> str:
    return "-" if value is None else f"{value} ms"


def show_profile_health(profiles: list) -> str:
    """One block per profile: navigation window, failures by layer, each egress circuit, typed read outcomes."""
    if not profiles:
        return "No profiles."
    lines = []
    for item in profiles:
        rate = item.get("successRate")
        success = "no navigations yet" if rate is None else f"success {round(rate * 100)}% of {item.get('samples', 0)}"
        lines.append(f"{item.get('profile', '?')}: {success} · commit p50 {_ms(item.get('p50CommitMs'))} / p90 {_ms(item.get('p90CommitMs'))}")
        layers = {k: v for k, v in (item.get("byLayer") or {}).items() if v}
        if layers:
            lines.append("  failures: " + ", ".join(f"{k} {v}" for k, v in layers.items()))
        for egress in item.get("egress") or []:
            state = egress.get("state", "closed")
            retry = f", retry in {max(1, round(egress['retryAfter'] / 1000))} s" if state != "closed" and egress.get("retryAfter") is not None else ""
            lines.append(f"  egress {egress.get('egress')}: {state}{retry} · {egress.get('consecutiveEgressFailures', 0)} in a row · trips {egress.get('trips', 0)}")
        outcomes = {k: v for k, v in ((item.get("reads") or {}).get("byOutcome") or {}).items() if v}
        if outcomes:
            lines.append("  reads: " + ", ".join(f"{k} {v}" for k, v in outcomes.items()))
    return "\n".join(lines)


def _suggested_resolver(entry: dict) -> list:
    """The network.resolvers entry that failing nodes of a feed need, as the feed names it (#81); nothing applies it."""
    lines = [f"DNS: {entry.get('hosts')} failing node host(s) of subscription {entry.get('subscription')} have a resolver of their own in the feed."]
    if entry.get("suffixes") and entry.get("servers"):
        mapping = {"subscription": entry.get("subscription"), "suffixes": entry["suffixes"], "servers": entry["servers"], **({"bootstrap": entry["bootstrap"]} if entry.get("bootstrap") else {})}
        lines.append(f"  If you trust it, add to network.resolvers and restart: {json.dumps(mapping, ensure_ascii=False)}")
    if entry.get("withheld"):
        lines.append(f"  {entry['withheld']} more resolver(s) in the feed are not shown; read them there (docs/managed-pool.md#node-host-resolvers)")
    return lines


def _pool_diagnostics(pool: dict) -> list:
    lines = []
    if failure := pool.get("failure"):
        reason = f"{failure.get('stage')}/{failure.get('cause')}"
        evidence = [str(failure[k]) for k in ("code", "evidence", "origins") if failure.get(k)]
        lines.append("managed pool: " + " · ".join([reason, *evidence]))
        if failure.get("hint"):
            lines.append(failure["hint"])
        if failure.get("nextAttempt"):
            lines.append(f"Next retry: {failure['nextAttempt']}")
    resolvers = pool.get("resolvers") or {}
    for gap in resolvers.get("uncovered", []):
        lines.append(f"DNS: subscription {gap['subscription']} has {gap['hosts']} host(s) without an approved mapping")
    for entry in resolvers.get("suggested", []):
        lines.extend(_suggested_resolver(entry))
    for conflict in resolvers.get("conflicts", []):
        lines.append(f"DNS: conflicting resolvers for {conflict['hosts']} host(s) across subscriptions {conflict['subscriptions']}")
    return lines
