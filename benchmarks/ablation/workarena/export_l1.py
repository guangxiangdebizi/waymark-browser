#!/usr/bin/env python3
"""
WorkArena L1 curriculum export (review r6 section 7.1 A1; issue #146).

Question: which (task type, official seed) does seed position p of task type t mean in the official WorkArena L1 agent
curriculum (meta_seed 42, 10 seeds per type, 15 steps, single tab)? Invariant: the mapping is the one the pinned
official code produces, in its own order, with repeated seeds kept (occurrence), and the export creates no instance and
touches no ServiceNow host.

It only imports the pinned packages and calls the two official functions the review names; nothing is instantiated:
  - BrowserGym 2706238abbbb9793cd55193b3417aae207979128,
    browsergym/experiments/.../benchmark/utils.py make_env_args_list_from_workarena_curriculum
  - WorkArena e885130962f61fb64ac305497996a46cfc7d18f0, src/browsergym/workarena/__init__.py get_all_tasks_agents
Both are Apache-2.0 (Copyright ServiceNow); this script calls them and copies nothing.

Run it in a dedicated virtual environment holding exactly those commits and playwright 1.44.0 (the WorkArena package
refuses any other playwright at import):

  python -m venv <venv>
  <venv>/Scripts/python -m pip install "playwright==1.44.0" \
    "browsergym-core @ git+https://github.com/ServiceNow/BrowserGym@2706238abbbb9793cd55193b3417aae207979128#subdirectory=browsergym/core" \
    "browsergym-experiments @ git+https://github.com/ServiceNow/BrowserGym@2706238abbbb9793cd55193b3417aae207979128#subdirectory=browsergym/experiments" \
    "browsergym-workarena @ git+https://github.com/ServiceNow/WorkArena@e885130962f61fb64ac305497996a46cfc7d18f0"
  <venv>/Scripts/python -I benchmarks/ablation/workarena/export_l1.py --out benchmarks/ablation/data/workarena

Output (byte-reproducible; no timestamps): l1-curriculum.v1.jsonl (one row per curriculum entry in official order:
task_id, position, official_seed, order, occurrence, max_steps, multi_tab) and l1-curriculum.v1.meta.json (commits as
installed, package versions, Python / NumPy / Playwright versions, meta_seed, curriculum SHA-256, counts, categories).
"""
import argparse
import hashlib
import json
import os
import platform
import sys
from collections import Counter
from importlib import metadata
from pathlib import Path

PINS = {
    "browsergym-workarena": ("https://github.com/ServiceNow/WorkArena", "e885130962f61fb64ac305497996a46cfc7d18f0"),
    "browsergym-core": ("https://github.com/ServiceNow/BrowserGym", "2706238abbbb9793cd55193b3417aae207979128"),
    "browsergym-experiments": ("https://github.com/ServiceNow/BrowserGym", "2706238abbbb9793cd55193b3417aae207979128"),
}
INSTANCE_VARIABLES = ("SNOW_INSTANCE_URL", "SNOW_INSTANCE_UNAME", "SNOW_INSTANCE_PWD", "SNOW_INSTANCE_POOL")
LEVEL, META_SEED, SEEDS_L1, MAX_STEPS = "l1", 42, 10, 15
SCHEMA = "wm-workarena-l1-curriculum/1"


def installed_commit(dist: str):
    """The VCS commit pip recorded for an installed distribution (PEP 610 direct_url.json), or None."""
    text = metadata.distribution(dist).read_text("direct_url.json")
    if not text:
        return None
    info = json.loads(text)
    return {"url": info.get("url"), "commit": (info.get("vcs_info") or {}).get("commit_id")}


def line(row: dict) -> str:
    return json.dumps(row, ensure_ascii=True, separators=(",", ":")) + "\n"


def export_l1(out: Path) -> dict:
    for var in INSTANCE_VARIABLES:
        if os.environ.get(var):
            raise SystemExit(f"refusing to export: {var} is set (the export must not see an instance)")
    os.environ["HF_HUB_OFFLINE"] = "1"  # the instance pool is a gated HF dataset; the export never needs it
    installed = {}
    for dist, (url, commit) in PINS.items():
        got = installed_commit(dist)
        if not got or got["commit"] != commit or got["url"] != url:
            raise SystemExit(f"refusing to export: {dist} is {got}, not {url}@{commit}")
        installed[dist] = {"url": url, "commit": commit, "version": metadata.version(dist)}
    if metadata.version("playwright") != "1.44.0":
        raise SystemExit("refusing to export: playwright must be 1.44.0")

    import numpy
    from browsergym.experiments.benchmark.utils import make_env_args_list_from_workarena_curriculum
    from browsergym.workarena import TASK_CATEGORY_MAP, get_all_tasks_agents

    args = make_env_args_list_from_workarena_curriculum(
        level=LEVEL, task_category_filter=None, meta_seed=META_SEED,
        max_steps=MAX_STEPS, curriculum_type="agent", seeds_l1=SEEDS_L1)
    source = get_all_tasks_agents(filter=LEVEL, meta_seed=META_SEED, n_seed_l1=SEEDS_L1, is_agent_curriculum=True)
    assert [(a.task_name, a.task_seed) for a in args] == [(cls.get_task_id(), int(seed)) for cls, seed in source]

    pos, seen, rows = Counter(), Counter(), []
    for order, a in enumerate(args):
        task, seed = a.task_name, int(a.task_seed)
        rows.append(dict(task_id=task, position=pos[task], official_seed=seed, order=order,
                         occurrence=seen[task, seed], max_steps=a.max_steps, multi_tab=False))
        pos[task] += 1
        seen[task, seed] += 1
    assert len(rows) == 330 and len(pos) == 33 and set(pos.values()) == {10}
    assert all(x["max_steps"] == 15 for x in rows)

    # BrowserGym's own benchmark definition says single tab for workarena_l1 (configs.py "workarena_l1").
    multi_tab = None
    try:
        from browsergym.experiments.benchmark.configs import DEFAULT_BENCHMARKS
        multi_tab = bool(DEFAULT_BENCHMARKS["workarena_l1"]().is_multi_tab)
    except Exception as err:  # recorded, never guessed
        multi_tab = f"not checked: {type(err).__name__}"
    if multi_tab is True:
        raise SystemExit("refusing to export: the pinned benchmark config says workarena_l1 is multi-tab")

    out.mkdir(parents=True, exist_ok=True)
    body = "".join(line(r) for r in rows).encode("ascii")
    (out / "l1-curriculum.v1.jsonl").write_bytes(body)
    packages = sorted(f"{d.metadata['Name']}=={d.version}" for d in metadata.distributions())
    meta = {
        "schema": SCHEMA,
        "derivation": "imported the pinned packages and called the official functions; no instance, no network",
        "sources": installed,
        "exporter_sha256": hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
        "packages_sha256": hashlib.sha256("\n".join(packages).encode("utf-8")).hexdigest(),
        "packages": packages,
        "python": platform.python_version(),
        "numpy": numpy.__version__,
        "playwright": metadata.version("playwright"),
        "level": LEVEL, "curriculum_type": "agent", "meta_seed": META_SEED, "seeds_l1": SEEDS_L1,
        "max_steps": MAX_STEPS, "multi_tab_config": multi_tab,
        "curriculum_file": "l1-curriculum.v1.jsonl",
        "curriculum_sha256": hashlib.sha256(body).hexdigest(),
        "task_types": len(pos), "positions": len(rows),
        "unique_task_seed_pairs": len(seen), "unique_seed_values": len({r["official_seed"] for r in rows}),
        "task_order": list(dict.fromkeys(r["task_id"] for r in rows)),
        "categories": {t: TASK_CATEGORY_MAP.get(t) for t in dict.fromkeys(r["task_id"] for r in rows)},
    }
    (out / "l1-curriculum.v1.meta.json").write_text(json.dumps(meta, indent=2, ensure_ascii=True) + "\n", encoding="ascii", newline="\n")
    return meta


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--out", required=True, type=Path)
    meta = export_l1(parser.parse_args().out)
    print(json.dumps({k: meta[k] for k in ("curriculum_sha256", "task_types", "positions", "unique_task_seed_pairs", "unique_seed_values")}))


if __name__ == "__main__":
    sys.exit(main())
