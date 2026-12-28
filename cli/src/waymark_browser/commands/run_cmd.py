"""Arguments of `waymark run`."""
import argparse
from ..cli_format import examples


def add_run_parser(sub) -> None:
    p = sub.add_parser("run", help="run one schedule, workflow or job file now, close everything it opened, leave a receipt", epilog=examples(
        "waymark run price-watch --until 50m --exit        # a workflow with a trusted module, or a schedule by name or id",
        "waymark run job.json --until 10m                  # a job in a file: {\"url\": ...} or {\"module\": ...}",
        "waymark run price-watch --then \"python load.py\"   # started once everything is closed; $WAYMARK_RECEIPT is the receipt",
        "waymark schedules install \"Daily prices\"          # let the operating system start it when it is due",
        "Exit code: 0 done or nothing to do, 8 more to do, 1 failed, 2 wrong call."))
    p.add_argument("target", help="a schedule (id or name), a workflow (id), or a .json file with a job")
    p.add_argument("--until", metavar="TIME", help="time box for all of it, e.g. 50m, 90s, 1h30m (default: the schedule's own limit)")
    p.add_argument("--exit", action="store_true", help="close the Waymark this run started; it always does, so this only says it")
    p.add_argument("--if-due", action="store_true", help="only when the schedule is due and nothing keeps it off; answers without a browser")
    p.add_argument("--then", metavar="COMMAND", help="shell command to run after done or more to do, once everything is closed")
    p.add_argument("--memory", type=int, default=1200, metavar="MB", help="free memory to wait for before starting a Waymark (default 1200)")
    p.add_argument("--data", metavar="DIR", help="a data folder of its own: separate sign-ins, history and pace")
    p.add_argument("--app-dir")
    p.add_argument("--home", help=argparse.SUPPRESS)
