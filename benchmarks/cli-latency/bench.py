"""Per-call latency of the Python CLI versus a persistent client versus raw HTTP MCP (#66).

Run against a Waymark you started yourself (any port), from the repository root:

    python benchmarks/cli-latency/bench.py --url http://127.0.0.1:PORT --n 20 --out result.json

The CLI runs from this checkout (PYTHONPATH=cli/src). Every row calls `evaluate("1+1")` on one tab this script opens,
with one fixed CLI identity (agent bench-66, session bench-66), so the app attributes all rows to the same session.
"""
from __future__ import annotations

import argparse
import http.client
import json
import math
import os
import statistics
import subprocess
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "cli" / "src"))

from waymark_browser import __version__  # noqa: E402

IDENTITY = {"WAYMARK_AGENT": "bench-66", "WAYMARK_SESSION": "bench-66"}


def stats(samples: list[float]) -> dict:
    ordered = sorted(samples)
    return {"n": len(ordered), "median_ms": round(statistics.median(ordered) * 1000, 1),
            "p90_ms": round(ordered[math.ceil(0.9 * len(ordered)) - 1] * 1000, 1),
            "mean_ms": round(statistics.fmean(ordered) * 1000, 1), "total_s": round(sum(ordered), 3)}


def timed_runs(command: list[str], n: int, env: dict) -> list[float]:
    samples = []
    for _ in range(n):
        start = time.perf_counter()
        done = subprocess.run(command, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        samples.append(time.perf_counter() - start)
        if done.returncode != 0:
            raise SystemExit(f"{command} failed ({done.returncode}): {done.stderr.decode(errors='replace')[-400:]}")
    return samples


def mcp_headers() -> dict:
    from waymark_browser import identity
    who = identity.detect(env=IDENTITY, interactive=False)
    headers = who.headers()
    headers.update({"Content-Type": "application/json", "Accept": "application/json, text/event-stream",
                    "MCP-Protocol-Version": "2025-03-26", "X-Waymark-Stateless": "1"})
    return headers


def raw_keepalive(url: str, page: int, n: int) -> list[float]:
    parts = urllib.parse.urlsplit(url)
    connection = http.client.HTTPConnection(parts.hostname, parts.port, timeout=30)
    headers, samples = mcp_headers(), []
    for i in range(n):
        body = json.dumps({"jsonrpc": "2.0", "id": i + 1, "method": "tools/call",
                           "params": {"name": "evaluate", "arguments": {"page": page, "expression": "1+1"}}})
        start = time.perf_counter()
        connection.request("POST", "/mcp", body=body, headers=headers)
        response = connection.getresponse()
        response.read()
        samples.append(time.perf_counter() - start)
    connection.close()
    return samples


def raw_new_connection(url: str, page: int, n: int) -> list[float]:
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    headers, samples = mcp_headers(), []
    for i in range(n):
        body = json.dumps({"jsonrpc": "2.0", "id": i + 1, "method": "tools/call",
                           "params": {"name": "evaluate", "arguments": {"page": page, "expression": "1+1"}}}).encode()
        start = time.perf_counter()
        with opener.open(urllib.request.Request(url + "/mcp", data=body, headers=headers, method="POST"), timeout=30) as res:
            res.read()
        samples.append(time.perf_counter() - start)
    return samples


def persistent_client(url: str, page: int, n: int) -> tuple[list[float], float]:
    from waymark_browser import WaymarkClient
    start = time.perf_counter()
    with WaymarkClient(url, agent=IDENTITY["WAYMARK_AGENT"], session=IDENTITY["WAYMARK_SESSION"]) as client:
        setup = time.perf_counter() - start
        samples = []
        for _ in range(n):
            start = time.perf_counter()
            value = client.call("evaluate", {"page": page, "expression": "1+1"})
            samples.append(time.perf_counter() - start)
            assert value["result"] == 2 and value["pageId"] == page, value
    return samples, setup


def wait_ready(url: str, seconds: int = 90) -> None:
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    for _ in range(seconds):
        try:
            with opener.open(url + "/health", timeout=2) as res:
                if json.load(res).get("ok"):
                    return
        except (OSError, ValueError):
            pass
        time.sleep(1)
    raise SystemExit(f"{url} did not become ready in {seconds} s")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--url", required=True)
    parser.add_argument("--n", type=int, default=20, help="process launches per CLI row")
    parser.add_argument("--calls", type=int, default=100, help="calls per in-process row")
    parser.add_argument("--out")
    parser.add_argument("--wait-only", action="store_true", help="wait (up to 90 s) until /health answers ok, then exit")
    opts = parser.parse_args()
    url = opts.url.rstrip("/")
    wait_ready(url)
    if opts.wait_only:
        return 0
    env = dict(os.environ, PYTHONPATH=str(ROOT / "cli" / "src"), WAYMARK_URL=url, PYTHONDONTWRITEBYTECODE="0", **IDENTITY)
    py = sys.executable

    from waymark_browser import client as client_module, identity
    setup_client = client_module.Client(url, headers=identity.detect(env=IDENTITY, interactive=False).headers())
    tab = setup_client.call("tabs", {"action": "new", "url": "about:blank"})
    page = tab["id"]
    assert setup_client.call("evaluate", {"page": page, "expression": "1+1"})["result"] == 2

    rows: dict[str, dict] = {}
    rows["python -c pass (interpreter floor)"] = stats(timed_runs([py, "-c", "pass"], opts.n, env))
    rows["python -m waymark_browser --version"] = stats(timed_runs([py, "-m", "waymark_browser", "--version"], opts.n, env))
    rows["CLI call evaluate (JSON args)"] = stats(timed_runs(
        [py, "-m", "waymark_browser", "call", "evaluate", json.dumps({"page": page, "expression": "1+1"})], opts.n, env))
    rows["CLI call evaluate page=P expression=1+1 (key=value)"] = stats(timed_runs(
        [py, "-m", "waymark_browser", "call", "evaluate", f"page={page}", "expression==1+1"], opts.n, env))
    rows["CLI eval P 1+1"] = stats(timed_runs([py, "-m", "waymark_browser", "eval", str(page), "1+1"], opts.n, env))
    samples, setup = persistent_client(url, page, opts.calls)
    rows["persistent Python client evaluate"] = {**stats(samples), "setup_ms": round(setup * 1000, 1)}
    rows["raw HTTP POST /mcp, new connection each"] = stats(raw_new_connection(url, page, opts.calls))
    rows["raw HTTP POST /mcp, keep-alive"] = stats(raw_keepalive(url, page, opts.calls))
    setup_client.call("tabs", {"action": "close", "page": page})

    result = {"cli_version": __version__, "python": sys.version.split()[0], "platform": sys.platform, "url": url, "rows": rows}
    width = max(map(len, rows))
    for name, row in rows.items():
        print(f"{name:<{width}}  median {row['median_ms']:>7} ms  p90 {row['p90_ms']:>7} ms  n={row['n']}")
    if opts.out:
        Path(opts.out).write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
