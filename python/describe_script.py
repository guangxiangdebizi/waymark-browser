"""Says what a Python script wants to be told, without running it.

Reads the script from standard input and its folder from the first argument, and prints one JSON object: `about`, `inputs`
(from argparse, click, typer or sys.argv) or, where the script has several, `commands` by name with the inputs of each,
`missing` packages of this very Python, and `traits` a person should know before the script runs by itself.
src/ecosystem/programs/describe.ts makes a form of it.
"""
import ast
import importlib.util
import json
import os
import sys

TYPES = {"int": "integer", "float": "number", "bool": "boolean", "str": "string", "Path": "string"}


def constant(node):
    """The value of a literal; None for whatever has to be computed."""
    try:
        return ast.literal_eval(node)
    except Exception:
        return None


def last_name(node):
    if isinstance(node, ast.Attribute):
        return node.attr
    return node.id if isinstance(node, ast.Name) else None


def words(call):
    return {word.arg: word.value for word in call.keywords if word.arg}


def plain(value):
    return value if isinstance(value, (str, int, float, bool)) else None


def type_of(node):
    return TYPES.get(last_name(node) or "", "string") if node is not None else "string"


def named(flags):
    """The long flag gives the name, as it does in argparse."""
    long = [flag for flag in flags if flag.startswith("--")]
    return (long or flags)[0]


def from_argparse(call):
    names = [constant(arg) for arg in call.args]
    names = [name for name in names if isinstance(name, str)]
    if not names:
        return None
    kw, flags = words(call), [name for name in names if name.startswith("-")]
    action, nargs = constant(kw.get("action")) if "action" in kw else None, constant(kw.get("nargs")) if "nargs" in kw else None
    if action in ("help", "version"):
        return None
    choices, default = constant(kw["choices"]) if "choices" in kw else None, constant(kw["default"]) if "default" in kw else None
    if "choices" in kw and choices is None and isinstance(kw["choices"], ast.Call) and last_name(kw["choices"].func) == "range":
        limits = [constant(arg) for arg in kw["choices"].args]
        choices = list(range(*limits)) if limits and all(isinstance(item, int) for item in limits) and len(range(*limits)) <= 50 else None
    found = {"name": named(flags) if flags else names[0], "type": type_of(kw.get("type")), "help": constant(kw["help"]) if "help" in kw else None}
    if flags:
        found["flag"], found["also"] = named(flags), [flag for flag in flags if flag != named(flags)]
    if action is None and found["type"] == "boolean":  # type=bool takes a word, and any word is yes
        found["type"], default = "string", None
    if action in ("store_true", "store_false", "count") or "BooleanOptionalAction" in ast.dump(kw.get("action", ast.Constant(None))):
        found["type"], default = "boolean", None
    if action in ("append", "extend"):  # adds to what it has already, so that is not said once more
        found["list"], found["each"], default = True, action == "append", None
    if nargs in ("+", "*") or isinstance(nargs, int) and nargs > 1:
        found["list"] = True
    if isinstance(choices, (list, tuple, set)):
        found["choices"] = [str(item) for item in choices]
    if plain(default) is not None:
        found["default"] = default
    elif isinstance(default, (list, tuple)) and default and all(isinstance(item, (str, int, float)) for item in default):
        found["default"] = list(default)
    found["required"] = constant(kw["required"]) is True if "required" in kw else not flags and nargs not in ("?", "*") and "default" not in kw
    return found


def from_click(call, option):
    names = [constant(arg) for arg in call.args]
    names = [name for name in names if isinstance(name, str)]
    if not names:
        return None
    kw, flags = words(call), [name for name in names if name.startswith("-")]
    found = {"name": named(flags) if flags else names[0], "type": type_of(kw.get("type")), "help": constant(kw["help"]) if "help" in kw else None}
    kind = kw.get("type")
    if isinstance(kind, ast.Call) and last_name(kind.func) == "Choice" and kind.args:
        found["choices"] = [str(item) for item in constant(kind.args[0]) or []] or None
    if option:
        flag = named(flags) if flags else "--" + names[0]
        found["flag"], found["also"] = flag.split("/")[0], [other.split("/")[0] for other in flags if other != flag]
        found["name"] = found["flag"]
        if constant(kw.get("is_flag", ast.Constant(None))) or "/" in flag:
            found["type"] = "boolean"
        elif found["type"] == "boolean":  # without is_flag it takes a word
            found["type"], found["choices"] = "string", ["true", "false"]
        if constant(kw.get("multiple", ast.Constant(None))):
            found["list"], found["each"] = True, True
        found["required"] = constant(kw.get("required", ast.Constant(None))) is True
    else:
        found["list"] = constant(kw.get("nargs", ast.Constant(1))) == -1
        found["required"] = constant(kw.get("required", ast.Constant(True))) is not False and "default" not in kw and not found["list"]
    default = constant(kw["default"]) if "default" in kw else None
    if plain(default) is not None and found["type"] != "boolean":
        found["default"] = str(default).lower() if isinstance(default, bool) else default
    return found


def from_typer(function):
    """A command of typer: an argument for each parameter without a default, a flag for each one with it."""
    args, found = function.args, []
    defaults = [None] * (len(args.args) - len(args.defaults)) + list(args.defaults)
    for arg, default in list(zip(args.args, defaults)) + list(zip(args.kwonlyargs, args.kw_defaults)):
        kind, said = arg.annotation, default if isinstance(default, ast.Call) else None
        value, required, positional = constant(default) if default is not None else None, default is None, default is None
        # Annotated[int, typer.Option(help="how many")] = 2 is the same as int = typer.Option(2, help="how many").
        if isinstance(kind, ast.Subscript) and last_name(kind.value) == "Annotated" and isinstance(kind.slice, ast.Tuple):
            kind, *more = kind.slice.elts
            said = next((item for item in more if isinstance(item, ast.Call)), said)
        helped = None
        if said is not None and last_name(said.func) in ("Option", "Argument"):
            kw = words(said)
            helped, positional = constant(kw["help"]) if "help" in kw else None, last_name(said.func) == "Argument"
            if said is default:
                value = constant(said.args[0]) if said.args else constant(kw.get("default", ast.Constant(None)))
                required = not said.args and "default" not in kw or bool(said.args) and isinstance(said.args[0], ast.Constant) and said.args[0].value is Ellipsis
        item = {"name": arg.arg, "type": type_of(kind) if not isinstance(kind, ast.Subscript) else "string", "help": helped, "required": required}
        if not positional:
            item["flag"] = "--" + arg.arg.replace("_", "-")
        if plain(value) is not None and item["type"] != "boolean":
            item["default"] = value
        found.append(item)
    return found


class Command:
    """What one command of a script wants to be told, and the commands below it."""

    def __init__(self, inputs=(), about=None):
        self.inputs, self.about, self.commands, self.below = list(inputs), about, {}, False

    def add(self, name, command):
        """One whose name is worked out while the script runs is there too, and goes by its place."""
        command.below = True
        self.commands[name if isinstance(name, str) else f"({len(self.commands) + 1})"] = command
        return command

    def told(self):
        return {**({"about": self.about} if self.about else {}), "inputs": self.inputs, **({"commands": {name: command.told() for name, command in self.commands.items()}} if self.commands else {})}


class Commands(ast.NodeVisitor):
    """Finds the commands of a script. It goes through the statements in their order, as one name often stands for one command after the other, and into a function where it is given a parser."""

    def __init__(self, tree):
        self.functions = {node.name: node for node in ast.walk(tree) if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))}
        self.names, self.found, self.inside = {}, [], []
        self.visit(tree)

    def whole(self):
        """The one that has the others below it."""
        return max((command for command in self.found if command.commands and not command.below), key=lambda command: len(command.commands), default=None)

    def of(self, node):
        """What a name stands for at this place, or what a call makes."""
        if isinstance(node, (ast.Name, ast.Attribute)):
            return self.names.get(ast.unparse(node))
        if not isinstance(node, ast.Call):
            return None
        on, name, kw = self.of(node.func.value) if isinstance(node.func, ast.Attribute) else None, last_name(node.func), words(node)
        given = [self.of(arg) for arg in node.args]
        if name in ("ArgumentParser", "Typer"):
            made = Command(item for parent in getattr(kw.get("parents"), "elts", []) for item in getattr(self.of(parent), "inputs", []))
            self.found.append(made)
            return made
        if on is not None:
            return self.on(on, name, node, kw, given)
        if isinstance(node.func, ast.Name) and name in self.functions and name not in self.inside and any(given):
            self.inside.append(name)
            self.body(self.functions[name], given)
            self.inside.pop()
        return None

    def on(self, command, name, node, kw, given):
        """A call of something that belongs to a command."""
        if name in ("add_subparsers", "add_argument_group", "add_mutually_exclusive_group"):
            return command
        if name == "add_parser":
            shared = [item for parent in getattr(kw.get("parents"), "elts", []) for item in getattr(self.of(parent), "inputs", [])]
            return command.add(constant(node.args[0]) if node.args else None, Command(shared, constant(kw["help"]) if "help" in kw else constant(kw["description"]) if "description" in kw else None))
        if name == "add_argument":
            item = from_argparse(node)
            command.inputs += [item] if item else []
        if name in ("add_command", "add_typer") and given and given[0]:
            command.add(constant(kw["name"]) if "name" in kw else constant(node.args[1]) if len(node.args) > 1 else getattr(node.args[0], "id", "").replace("_", "-"), given[0])
        return None

    def body(self, function, given=()):
        """The statements of a function. What it calls its parameters is something else than what has that name outside."""
        names = [arg.arg for arg in function.args.posonlyargs + function.args.args + function.args.kwonlyargs]
        before = {name: self.names.pop(name) for name in names if name in self.names}
        self.names.update({name: value for name, value in zip(names, given) if value})
        for statement in function.body:
            self.visit(statement)
        for name in names:
            self.names.pop(name, None)
        self.names.update(before)

    def visit_FunctionDef(self, node):
        self.decorated(node)
        self.body(node)

    visit_AsyncFunctionDef = visit_FunctionDef

    def decorated(self, node):
        """A command or a group of click or typer: a decorator of a group, an app, or click itself."""
        for call in node.decorator_list:
            func, args, kw = (call.func, call.args, words(call)) if isinstance(call, ast.Call) else (call, [], {})
            if last_name(func) not in ("command", "group") or not isinstance(func, ast.Attribute):
                continue
            owner, options = self.of(func.value), [from_click(item, last_name(item.func) == "option") for item in node.decorator_list if isinstance(item, ast.Call) and last_name(item.func) in ("option", "argument")]
            if owner is None and last_name(func.value) != "click":
                continue
            made = Command([item for item in options if item] or (from_typer(node) if owner is not None else []), ast.get_docstring(node))
            self.names[node.name] = made
            self.found.append(made)
            if owner is not None:
                name = constant(args[0]) if args else constant(kw["name"]) if "name" in kw else None
                owner.add(name or node.name.lower().replace("_", "-"), made)

    def visit_Assign(self, node):
        made = self.of(node.value)
        for target in node.targets:
            if made is not None:
                self.names[ast.unparse(target)] = made

    def visit_Call(self, node):
        self.of(node)


def from_argv(tree):
    """sys.argv[2]: at least two words are wanted."""
    most, optional = 0, False
    for node in ast.walk(tree):
        if isinstance(node, ast.Subscript) and last_name(node.value) == "argv":
            index = constant(node.slice)
            if isinstance(index, int) and 0 < index <= 20:
                most = max(most, index)
        if isinstance(node, ast.Call) and last_name(node.func) == "len" and node.args and last_name(node.args[0]) == "argv":
            optional = True
    return [{"name": f"arg{number}", "type": "string", "help": None, "required": not optional} for number in range(1, most + 1)]


def wanted_of(tree):
    """The inputs of the script, or of each of its commands. An app of typer that has one command has no word for it."""
    whole = Commands(tree).whole()
    if whole is not None:
        only = list(whole.commands.values())[0]
        return whole.told() if len(whole.commands) > 1 or whole.inputs or only.commands or not typer_app(tree) else {"inputs": only.inputs}
    functions = {node.name: node for node in ast.walk(tree) if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))}
    parsed, clicked, typed = [], [], []
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call):
            continue
        name = last_name(node.func)
        if name == "add_argument":
            parsed.append((node.lineno, node.col_offset, from_argparse(node)))
        elif name in ("option", "argument") and isinstance(node.func, ast.Attribute) and last_name(node.func.value) == "click":
            clicked.append((node.lineno, node.col_offset, from_click(node, name == "option")))
        elif name == "run" and isinstance(node.func, ast.Attribute) and last_name(node.func.value) == "typer" and node.args and last_name(node.args[0]) in functions:
            typed = from_typer(functions[last_name(node.args[0])])
    return {"inputs": [item for _, _, item in sorted(parsed + clicked, key=lambda part: part[:2]) if item] or typed or from_argv(tree)}


def typer_app(tree):
    return any(isinstance(node, ast.Call) and last_name(node.func) == "Typer" for node in ast.walk(tree)) and not any(isinstance(node, ast.Attribute) and node.attr == "callback" for node in ast.walk(tree))


def about_of(tree):
    text = ast.get_docstring(tree) or ""
    for node in ast.walk(tree):
        if not text and isinstance(node, ast.Call) and last_name(node.func) == "ArgumentParser" and "description" in words(node):
            said = constant(words(node)["description"])
            text = said if isinstance(said, str) else ""
    return text.strip()


def missing_of(tree, folder):
    """Packages this Python does not have. A module beside the script counts as there; one that is imported in a try has a way out, and one for type checkers is never imported."""
    guarded = {id(inner) for node in ast.walk(tree) if isinstance(node, ast.Try) or isinstance(node, ast.If) and last_name(node.test) == "TYPE_CHECKING" for part in node.body for inner in ast.walk(part)}
    names = set()
    for node in ast.walk(tree):
        if id(node) in guarded:
            continue
        if isinstance(node, ast.Import):
            names.update(alias.name.split(".")[0] for alias in node.names)
        elif isinstance(node, ast.ImportFrom) and not node.level and node.module:
            names.add(node.module.split(".")[0])
    beside = {os.path.splitext(name)[0] for name in os.listdir(folder)} if folder and os.path.isdir(folder) else set()
    gone = []
    for name in sorted(names - beside - set(getattr(sys, "stdlib_module_names", ())) - set(sys.builtin_module_names)):
        try:
            there = importlib.util.find_spec(name) is not None
        except Exception:
            there = True
        if not there:
            gone.append(name)
    return gone


def traits_of(tree):
    """What goes wrong once nobody sits in front of it."""
    found = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "input":
            found.append("asks")
        if isinstance(node, ast.While) and constant(node.test) in (True, 1):
            inside = [inner for part in node.body for inner in ast.walk(part)]
            if any(isinstance(inner, ast.Call) and last_name(inner.func) == "sleep" for inner in inside) and not any(isinstance(inner, (ast.Break, ast.Return)) for inner in inside):
                found.append("repeats")
        if isinstance(node, ast.Call) and last_name(node.func) in ("run_pending", "BlockingScheduler", "serve_forever", "run_forever", "mainloop"):
            found.append("repeats")
        # sys.path.insert(0, …), site.addsitedir(…), sys.path[:0] = […]: it finds modules where nobody can tell from here.
        if isinstance(node, ast.Call) and (last_name(node.func) == "addsitedir" or isinstance(node.func, ast.Attribute) and is_path(node.func.value)):
            found.append("paths")
        if isinstance(node, (ast.Assign, ast.AugAssign)) and any(is_path(part) for target in (node.targets if isinstance(node, ast.Assign) else [node.target]) for part in ast.walk(target)):
            found.append("paths")
    return sorted(set(found))


def is_path(node):
    return isinstance(node, ast.Attribute) and node.attr == "path" and last_name(node.value) == "sys"


def main():
    source, folder = sys.stdin.buffer.read(), sys.argv[1] if len(sys.argv) > 1 else ""
    try:
        tree = ast.parse(source)
    except SyntaxError as error:
        return {"python": sys.version.split()[0], "wrong": {"line": error.lineno, "message": error.msg}}
    wanted = wanted_of(tree)
    return {"python": sys.version.split()[0], **wanted, "about": about_of(tree), "missing": missing_of(tree, folder), "traits": traits_of(tree)}


if __name__ == "__main__":
    sys.stdout.buffer.write(json.dumps(main(), ensure_ascii=False).encode("utf-8"))
