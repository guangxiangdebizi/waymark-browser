"""Render named profiles and their configured routes."""


def show_profiles(profiles: list, settings: dict | None = None) -> str:
    if not profiles:
        return "\n".join(["No profiles.", *_settings(settings)])
    width = max(len(item.get("name", "")) for item in profiles) + 2
    indent = " " * width
    lines = []
    for item in profiles:
        label = f" ({item['label']})" if item.get("label") and item.get("label") != item.get("name") else ""
        tabs = item.get("tabs", 0)
        engine = f" [{item['engine']}]" if item.get("engine") else ""
        lines.append(f"{item.get('name', '?'):<{width}}{tabs} tab{'' if tabs == 1 else 's'}{label}{engine}")
        lines.append(f"{indent}network: {item.get('proxy')}")
        lines.append(f"{indent}data: {item.get('dir')}")
    lines.extend(_settings(settings))
    lines.append("Open a tab in a profile: waymark open URL --profile NAME. Profiles are declared in the settings file (docs/profiles.md).")
    return "\n".join(lines)


def _settings(settings: dict | None) -> list:
    """Which settings files were read and which one --configure writes: paths and names only."""
    if not settings:
        return []
    created = "" if settings.get("writeTargetExists") else " (created on the first change)"
    lines = [f"Settings: profiles --configure writes {settings.get('writeTarget')}{created}"]
    layers = settings.get("layers") or []
    if len(layers) > 1 or (layers and layers[0].get("file") != settings.get("writeTarget")):
        lines.append("  read at startup, later wins per profile name: " + " -> ".join(layer.get("file", "?") for layer in layers))
    for item in settings.get("shadowed") or []:
        lines.append(f"  profile {item.get('profile')} in {item.get('file')} is replaced by {item.get('by')}")
    return lines
