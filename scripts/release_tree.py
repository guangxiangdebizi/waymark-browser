"""Nothing stands at the top of a release but what `top` in scripts/release-paths.json lists (#454).

    python scripts/release_tree.py [COMMIT]                     # one commit, HEAD without a name
    python scripts/release_tree.py [COMMIT] --since BASE        # each commit after BASE: what a later one removes stays in the history

A file that was committed by mistake, such as notes, an export or a folder for one's own use, stops the pull request and the
release until somebody has entered it there or taken it out of the history.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import subprocess
import sys

LIST = "scripts/release-paths.json"


def git(repo: Path, *words: str) -> str:
    return subprocess.run(["git", "-C", str(repo), *words], check=True, stdout=subprocess.PIPE, encoding="utf-8").stdout


def unlisted(repo: Path, commit: str, since: str | None = None) -> dict[str, str]:
    """Each name that is not on the list, with a commit that holds it. The list of `commit` counts for those before it too."""
    listed = set(json.loads(git(repo, "show", f"{commit}:{LIST}"))["top"])
    commits = git(repo, "rev-list", f"{since}..{commit}").split() if since else [commit]
    return {name: one for one in commits for name in git(repo, "ls-tree", "-z", "--name-only", one).split("\0") if name and name not in listed}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("commit", nargs="?", default="HEAD")
    parser.add_argument("--since", metavar="BASE", help="look at every commit after this one")
    parser.add_argument("--repo", type=Path, default=Path.cwd(), help=argparse.SUPPRESS)
    args = parser.parse_args()
    wrong = unlisted(args.repo, args.commit, args.since)
    for name, commit in sorted(wrong.items()):
        print(f"{name} (in {commit[:12]}) is not in `top` of {LIST}. Enter it if releases are to have it, or take it out of the history.")
    return int(bool(wrong))


if __name__ == "__main__":
    sys.exit(main())
