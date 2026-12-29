"""`waymark profiles --create/--duplicate/--delete/--restore/...`: a profile's life beyond its settings (#114)."""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Callable

from ..cli_input import read_text
from ..whole_file import write_output

LIFECYCLE = ("create", "duplicate", "delete", "trash", "restore", "purge", "groups", "set_group", "templates", "save_template",
             "remove_template", "export", "import_file", "list_extensions", "install_extension", "remove_extension")


def add_lifecycle_args(p: Any) -> None:
    p.add_argument("--create", metavar="NAME", help="make a profile; a name is all it needs (with --template, --group)")
    p.add_argument("--duplicate", metavar="NAME", help="copy a profile's settings to --to NEW (sign-ins and site data stay)")
    p.add_argument("--to", metavar="NEW", help="with --duplicate: the new profile's name")
    p.add_argument("--delete", metavar="NAME", help="move a profile without open tabs to the trash")
    p.add_argument("--trash", action="store_true", help="list the trash and folders still to be removed")
    p.add_argument("--restore", metavar="NAME", help="take a profile back from the trash, with its folder")
    p.add_argument("--purge", metavar="NAME", help="remove a trashed profile and its folder for good")
    p.add_argument("--groups", action="store_true", help="list groups and their profiles")
    p.add_argument("--set-group", nargs=2, metavar=("NAME", "GROUP"), help='put a profile in a group ("" for none)')
    p.add_argument("--group", help="with --create: the group to put it in")
    p.add_argument("--anonymous", action="store_true", help="with --create: a visitor profile that keeps no sign-ins")
    p.add_argument("--templates", action="store_true", help="list templates")
    p.add_argument("--save-template", nargs=2, metavar=("TEMPLATE", "PROFILE"), help="keep a profile's settings as a template")
    p.add_argument("--remove-template", metavar="TEMPLATE", help="remove a template")
    p.add_argument("--template", help="with --create: start from this template")
    p.add_argument("--export", nargs="?", const="-", metavar="FILE", help="write every profile's settings, without secrets, as JSON (- or none: stdout)")
    p.add_argument("--list-extensions", action="store_true", help="the installed extensions, and what each profile's browser loads")
    p.add_argument("--install-extension", metavar="FILE", help="install a .zip or .crx; its id stays the same when installed again")
    p.add_argument("--remove-extension", metavar="ID", help="remove an installed extension")
    p.add_argument("--import", dest="import_file", metavar="FILE", help="read an export or a JSON list of rows; the same file twice changes nothing")


def wants_lifecycle(args: Any) -> bool:
    return any(getattr(args, name, None) not in (None, False) for name in LIFECYCLE)


def read_json(path: str) -> Any:
    text = read_text(path)
    try:
        return json.loads(text)
    except json.JSONDecodeError as error:
        raise SystemExit(f"{path} is not JSON: {error}") from None


def lifecycle_payload(args: Any) -> dict[str, Any]:
    chosen = [name for name in LIFECYCLE if getattr(args, name, None) not in (None, False)]
    if len(chosen) > 1:
        raise SystemExit(f"choose one of --{', --'.join(name.replace('_', '-') for name in chosen)}")
    name = chosen[0]
    if name == "create":
        return {"action": "create", "profile": args.create, **({"anonymous": True} if args.anonymous else {}),
                **({"template": args.template} if args.template else {}), **({"group": args.group} if args.group else {})}
    if name == "duplicate":
        if not args.to:
            raise SystemExit("--duplicate needs --to NEW")
        return {"action": "duplicate", "profile": args.duplicate, "to": args.to}
    if name == "set_group":
        return {"action": "groups", "profile": args.set_group[0], "group": args.set_group[1]}
    if name == "save_template":
        return {"action": "templates", "template": args.save_template[0], "profile": args.save_template[1]}
    if name == "remove_template":
        return {"action": "purge", "template": args.remove_template}
    if name == "import_file":
        return {"action": "import", "data": read_json(args.import_file)}
    if name == "list_extensions":
        return {"action": "extensions"}
    if name == "install_extension":
        return {"action": "extensions", "extension": str(Path(args.install_extension).resolve())}
    if name == "remove_extension":
        return {"action": "purge", "extension": args.remove_extension}
    if name in ("delete", "restore", "purge"):
        return {"action": name, "profile": getattr(args, name)}
    return {"action": name}


def run_lifecycle(client: Any, args: Any, emit: Callable[[Any, bool], None]) -> int:
    payload = lifecycle_payload(args)
    result = client.call("profiles", payload)
    if payload["action"] == "export" and args.export != "-":
        write_output(args.export, [json.dumps(result, ensure_ascii=False, indent=2).encode("utf-8", "backslashreplace")])
        emit({"exported": len(result.get("profiles") or []), "file": args.export}, True)
        return 0
    emit(result, True)
    return 1 if payload["action"] == "import" and result.get("failed") else 0
