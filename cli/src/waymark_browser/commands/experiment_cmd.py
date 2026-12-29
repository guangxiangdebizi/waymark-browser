"""`waymark experiment`: switch Waymark's layers one at a time on a local test site (docs/experiments.md)."""
from __future__ import annotations

import argparse
import subprocess
from pathlib import Path
from typing import Any

from ..app import find_app_dir, tool


def add_experiment_parser(sub: Any) -> None:
    p = sub.add_parser("experiment", help="switch the layers of Waymark one at a time and see what a site notices", epilog=(
        "examples:\n"
        "  waymark experiment factors                          # the layers and their values\n"
        "  waymark experiment run --matrix subtract            # Waymark as it is, each layer taken away by itself, ten times\n"
        "  waymark experiment run --matrix add                 # a plain browser, each layer added by itself\n"
        "  waymark experiment run --matrix mine.json --repeat 20 --seed 7\n"
        "  waymark experiment report data/experiments/FILE.jsonl\n"
        "  waymark experiment record                           # your own pointer movement, for input.model=replay"))
    p.add_argument("operation", choices=["factors", "run", "report", "record"])
    p.add_argument("file", nargs="?", help="report: the results of a run")
    p.add_argument("--matrix", help="subtract, add, or a JSON file")
    p.add_argument("--repeat", type=int, help="rounds; each has every condition once (default 10)")
    p.add_argument("--seed", type=int, help="the same seed gives the same order, devices and input (default 1)")
    p.add_argument("--parallel", type=int, help="how many at once (default 1)")
    p.add_argument("--out", help="folder for the results (default data/experiments in the app folder)")
    p.add_argument("--app-dir")


def experiment_command(args: argparse.Namespace, app_dir: str, node: str) -> list[str]:
    if args.matrix not in (None, "subtract", "add"):
        # The runner works in the app's folder; the file is in that of the person who names it.
        args.matrix = Path(args.matrix).expanduser().resolve()
        if not args.matrix.is_file():
            raise SystemExit(f"--matrix is subtract, add or a JSON file, and there is no {args.matrix}.")
    command = [node, f"{app_dir}/dist/app/experiment/main.js", args.operation]
    if args.file:
        command.append(args.file)
    for name in ("matrix", "repeat", "seed", "parallel", "out"):
        value = getattr(args, name)
        if value is not None:
            command += [f"--{name}", str(value)]
    return command


def run_experiment_cmd(args: argparse.Namespace) -> int:
    app_dir, node = find_app_dir(args.app_dir), tool("node")
    if app_dir is None or node is None:
        raise SystemExit("experiment needs the installed app and Node.js: run `waymark setup`, or pass --app-dir")
    if not (app_dir / "dist" / "app" / "experiment" / "main.js").is_file():
        raise SystemExit(f"The Waymark in {app_dir} has no experiment runner; update it with `waymark setup`")
    return subprocess.run(experiment_command(args, app_dir.as_posix(), node), cwd=None if args.out or args.operation == "report" else app_dir).returncode
