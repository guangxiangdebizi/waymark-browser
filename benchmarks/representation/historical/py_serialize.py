"""Run the 2026-12-09 serialisers, unchanged, on the committed fixtures (historical, non-browser).

The historical script (run_token_bench.py, with an example hostname) builds two texts from static HTML with its
own Python rules: serialize_cleaned_a11y_tree ("cleaned_a11y_tree") and serialize_waymark_snapshot
("waymark_snapshot"). Neither comes from a browser or from the Waymark runtime. This wrapper imports
the module and calls those two functions exactly as its run_benchmark() did: the fixture is read with
Path.read_text(encoding="utf-8") (universal newlines, so CRLF becomes LF) and passed with the
scenario's historical URL.

The module imports matplotlib and tiktoken at top level for plotting and counting; neither is used by
the two serialisers, so empty stand-ins are installed before the import. Token counting is done by
the TypeScript runner, not here.

Usage:
  python -I py_serialize.py <fixtures_dir>                 -> JSON on stdout
  python -I py_serialize.py --generate <empty_output_dir>  -> runs build_fixtures() there, prints SHA-256s
"""
from __future__ import annotations

import hashlib
import importlib.util
import json
import sys
import types
from pathlib import Path

HERE = Path(__file__).resolve().parent


def _stub_modules() -> None:
    mpl = types.ModuleType("matplotlib")
    mpl.use = lambda *_a, **_k: None  # type: ignore[attr-defined]
    pyplot = types.ModuleType("matplotlib.pyplot")
    mpl.pyplot = pyplot  # type: ignore[attr-defined]
    sys.modules.setdefault("matplotlib", mpl)
    sys.modules.setdefault("matplotlib.pyplot", pyplot)
    sys.modules.setdefault("tiktoken", types.ModuleType("tiktoken"))


def _load():
    _stub_modules()
    spec = importlib.util.spec_from_file_location("run_token_bench_20261209", HERE / "run_token_bench.py")
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    sys.modules[spec.name] = module  # dataclasses look the defining module up by name
    spec.loader.exec_module(module)
    return module


def main(argv: list[str]) -> int:
    bench = _load()
    if len(argv) == 3 and argv[1] == "--generate":
        out = Path(argv[2])
        if out.exists() and any(out.iterdir()):
            print(f"refusing to write into non-empty {out}", file=sys.stderr)
            return 2
        bench.build_fixtures(out)
        sums = {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in sorted(out.glob("*.html"))}
        print(json.dumps(sums, indent=2))
        return 0
    if len(argv) != 2:
        print(__doc__, file=sys.stderr)
        return 2
    fixtures = Path(argv[1])
    import bs4  # noqa: PLC0415 - versions recorded in the manifest
    import lxml.etree  # noqa: PLC0415

    result = {
        "script": "run_token_bench.py",
        "script_sha256": hashlib.sha256((HERE / "run_token_bench.py").read_bytes()).hexdigest(),
        "python": sys.version.split()[0],
        "beautifulsoup4": bs4.__version__,
        "lxml": ".".join(str(x) for x in lxml.etree.LXML_VERSION),
        "scenarios": {},
    }
    for sc in bench.SCENARIOS:
        html_text = (fixtures / sc.filename).read_text(encoding="utf-8")
        tree = bench.serialize_cleaned_a11y_tree(html_text, sc.url)
        snap, refs, headings = bench.serialize_waymark_snapshot(html_text, sc.url)
        result["scenarios"][sc.filename] = {
            "scenario_id": sc.scenario_id,
            "url": sc.url,
            "raw_html_text": html_text,
            "cleaned_a11y_tree": tree,
            "waymark_snapshot": snap,
            "interactive_refs": refs,
            "headings": headings,
        }
    sys.stdout.buffer.write(json.dumps(result, ensure_ascii=False).encode("utf-8"))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
