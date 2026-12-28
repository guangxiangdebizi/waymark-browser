"""Public commands for the managed pool."""
import sys
import time

from ..cli_input import json_source


def add_network(sub):
    actions = sub.add_parser("network", help="managed proxy pool").add_subparsers(dest="network_action", required=True)
    actions.add_parser("status").add_argument("--days", type=int)
    assign = actions.add_parser("assign", help="choose a profile exit")
    assign.add_argument("profile")
    assign.add_argument("--node", required=True, help="none (managed without a node), public, auto, region:CC, a name, direct or system")
    nodes = actions.add_parser("nodes")
    nodes.add_argument("--profile")
    nodes.add_argument("--alive", action="store_true")
    nodes.add_argument("--region")
    nodes.add_argument("--limit", type=int)
    rules = actions.add_parser("rules", help="inspect, replace or check managed network policy")
    rules.add_argument("op", choices=["get", "set", "test", "explain"])
    rules.add_argument("--file", help="JSON policy object, or - for standard input; test without it checks the rules in use")
    rules.add_argument("--target", "--url", dest="network_target", help="address to explain without sending a request")
    rules.add_argument("--profile")
    rules.add_argument("--purpose", choices=["browser", "download"])
    settings = actions.add_parser("settings")
    settings.add_argument("--underlay", help="system, direct, interface:NAME, via:NAME or inherit")
    settings.add_argument("--profile")
    settings.add_argument("--test-concurrency", type=int)
    settings.add_argument("--traffic-days", type=int)
    proxy = actions.add_parser("proxy", help="a temporary authenticated proxy URL for downloads")
    whom = proxy.add_mutually_exclusive_group(required=True)
    whom.add_argument("--profile")
    whom.add_argument("--anonymous", action="store_true")
    proxy.add_argument("--ttl-seconds", type=int)
    actions.add_parser("revoke").add_argument("lease")
    test = actions.add_parser("test", help="measure node delays; follow progress on stderr")
    test.add_argument("--no-wait", action="store_true")
    test.add_argument("--profile")
    test.add_argument("--node")
    test.add_argument("--region")


def run_network(client, args, as_json, emit):
    action = args.network_action
    filters = {k: getattr(args, k) for k in ("profile", "node", "region") if getattr(args, k, None)}
    if action == "status" and args.days is not None:
        filters["days"] = args.days
    if action == "nodes":
        if args.alive:
            filters["alive"] = True
        if args.limit is not None:
            filters["limit"] = args.limit
    if action == "settings":
        if args.underlay:
            filters["underlay"] = None if args.underlay == "inherit" else args.underlay
        if args.test_concurrency is not None:
            filters["testConcurrency"] = args.test_concurrency
        if args.traffic_days is not None:
            filters["trafficDays"] = args.traffic_days
    if action == "rules":
        filters["op"] = args.op
        if args.op in ("set", "test"):
            if args.op == "set" and not args.file:
                raise SystemExit("network rules set: name the policy with --file PATH, or - for standard input. `network rules get` shows the one in use. Nothing was changed.")
            data = json_source(None, args.file, "The policy") if args.file else {}
            if not isinstance(data, dict):
                raise SystemExit('The policy is an object such as {"rules": [], "underlay": "system"}. Nothing was changed.')
            filters.update({key: data[key] for key in ("rules", "hops", "underlay") if key in data})
        if args.network_target:
            filters["url"] = args.network_target
        if args.purpose:
            filters["purpose"] = args.purpose
    if action == "proxy":
        if args.anonymous:
            filters["anonymous"] = True
        if args.ttl_seconds is not None:
            filters["ttlSeconds"] = args.ttl_seconds
        reply = client.call("network", {"action": action, **filters})
        emit(reply if as_json else reply["url"], as_json)
        return 0
    if action == "revoke":
        filters["lease"] = args.lease
    result = client.call("network", {"action": action, **filters})
    if action != "test" or args.no_wait:
        emit(result, True)
        return 0
    job = result["job"]
    while job["state"] in ("starting", "running"):
        print(f"{job['id']} {job['done']}/{job['total']}", file=sys.stderr)
        time.sleep(1)
        latest = client.call("network", {"action": "status"}).get("job")
        if not latest or latest["id"] != job["id"]:
            print("Network test interrupted or replaced.", file=sys.stderr)
            return 1
        job = latest
    if job["state"] != "complete":
        emit({"job": job}, True)
        return 1
    nodes = client.call("network", {"action": "nodes", **filters, "limit": max(1, job["total"])})
    emit({"job": job, **nodes}, True)
    return 0
