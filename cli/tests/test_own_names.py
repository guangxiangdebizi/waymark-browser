"""What a module of the command line or of scripts/ takes from another of them is there (#317): a function that moved was still called at its old place."""
from __future__ import annotations

import ast
import importlib
import sys
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
PACKAGE = REPO / "cli/src/waymark_browser"
if not PACKAGE.is_dir():
    raise unittest.SkipTest("needs the repository, not just a Python sdist")


def module(name: str):
    try:
        return importlib.import_module(name)
    except ModuleNotFoundError as error:
        if error.name and name.startswith(error.name):
            return None
        raise


def missing(tree: ast.Module, home: str, own) -> list[str]:
    """Names that are taken from an own module and are not in it. `own` says whether a module is one of ours."""
    modules, wrong = {}, []
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            modules.update({item.asname or item.name: module(item.name) for item in node.names if own(item.name)})
        elif isinstance(node, ast.ImportFrom):
            up = home.split(".")[: len(home.split(".")) - node.level + 1] if node.level else []
            source = ".".join([*up, *([node.module] if node.module else [])])
            for item in node.names if own(source) else []:
                if found := module(f"{source}.{item.name}"):
                    modules[item.asname or item.name] = found
                elif item.name != "*" and not hasattr(module(source), item.name):
                    wrong.append(f"line {node.lineno}: {source} has no {item.name}")
    # A name that is also a parameter or a variable somewhere in the file says nothing.
    other = {node.arg for node in ast.walk(tree) if isinstance(node, ast.arg)} | {node.id for node in ast.walk(tree) if isinstance(node, ast.Name) and not isinstance(node.ctx, ast.Load)}
    for node in ast.walk(tree):
        if isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name) and node.value.id in modules.keys() - other:
            if modules[node.value.id] and not hasattr(modules[node.value.id], node.attr):
                wrong.append(f"line {node.lineno}: {node.value.id} has no {node.attr}")
    return wrong


class OwnNames(unittest.TestCase):
    def setUp(self):
        for folder in (PACKAGE.parent, REPO / "scripts"):
            if str(folder) not in sys.path:
                sys.path.insert(0, str(folder))
                self.addCleanup(sys.path.remove, str(folder))

    def test_every_name_taken_from_another_module_is_there(self):
        scripts = {file.stem for file in (REPO / "scripts").glob("*.py")}
        for file in sorted([*PACKAGE.rglob("*.py"), *(REPO / "scripts").glob("*.py")]):
            home = ".".join(file.relative_to(PACKAGE.parent).parent.parts) if PACKAGE in file.parents else ""
            with self.subTest(file=str(file.relative_to(REPO))):
                self.assertEqual(missing(ast.parse(file.read_text(encoding="utf-8-sig")), home, lambda name: name.split(".")[0] in {"waymark_browser", *scripts}), [])

    def test_a_function_that_moved_is_noticed(self):
        own = lambda name: name.startswith("waymark_browser")  # noqa: E731
        self.assertEqual(missing(ast.parse("from . import app\napp.alive(1)"), "waymark_browser", own), ["line 2: app has no alive"])
        self.assertEqual(missing(ast.parse("from .stopping import alife"), "waymark_browser", own), ["line 1: waymark_browser.stopping has no alife"])
        self.assertEqual(missing(ast.parse("from . import stopping\nfrom .client import Client\nstopping.alive(1)"), "waymark_browser", own), [])


if __name__ == "__main__":
    unittest.main()
