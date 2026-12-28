"""The text of another program's settings file (JSON, JSON with comments, TOML): which strings it holds and where they
stand, so that one of them can be changed while every other character stays as it is (#49).

Only strings are of interest here. Whether a file is valid is decided by the json and tomllib modules (tomllib from
Python 3.11), not by these scanners.
"""
from __future__ import annotations

import json
import re
from typing import Iterator, NamedTuple

try:
    import tomllib
except ImportError:  # Python < 3.11
    tomllib = None

JSON_TOKEN = re.compile(r'"(?:\\.|[^"\\])*"|//[^\n]*|/\*.*?\*/|[{}\[\]:,]|[^\s{}\[\]:,"/]+|/', re.S)
TOML_TOKEN = re.compile(r'#[^\n]*|"""(?:\\.|[^\\])*?"""|\'\'\'.*?\'\'\'|"(?:\\.|[^"\\\n])*"|\'[^\'\n]*\'|\n|[\[\]{}=,.]|[^\s\[\]{}=,.#"\']+|["\']', re.S)


class Text(NamedTuple):
    path: tuple  # keys and list positions that lead to it
    value: str
    start: int  # of its literal, quotes included
    end: int


def plain_json(text: str) -> str:
    """JSON as editors allow it, with comments and trailing commas blanked: valid JSON, every position unchanged."""
    cuts, comma = [], None
    for token in JSON_TOKEN.finditer(text):
        word = token.group()
        if word[:2] in ("//", "/*"):
            cuts.append(token.span())
            continue
        if word in ("}", "]") and comma:
            cuts.append(comma)
        comma = token.span() if word == "," else None
    for start, end in sorted(cuts, reverse=True):
        text = text[:start] + re.sub(r"[^\n]", " ", text[start:end]) + text[end:]
    return text


def load_json(text: str) -> tuple[object, str]:
    """(data, the text its positions belong to). Raises ValueError when it is not JSON, with or without comments."""
    text = text or "{}"
    try:
        return json.loads(text), text
    except ValueError:
        plain = plain_json(text)
        return json.loads(plain), plain


def _json_texts(text: str) -> Iterator[Text]:
    path: list = []
    lists: list[bool] = []
    for token in JSON_TOKEN.finditer(text):
        word = token.group()
        if word in ("{", "["):
            lists.append(word == "[")
            path.append(0 if word == "[" else None)
        elif word in ("}", "]"):
            lists.pop()
            path.pop()
        elif word == ",":
            path[-1] = path[-1] + 1 if lists[-1] else None
        elif word[0] == '"':
            if lists and not lists[-1] and path[-1] is None:
                path[-1] = json.loads(word)
            else:
                yield Text(tuple(path), json.loads(word), *token.span())


def _toml_string(word: str) -> str | None:
    if word[:3] in ('"""', "'''"):
        return None  # more than one line: nothing an address stands in
    if word[0] == "'":
        return word[1:-1] if len(word) > 1 else None
    try:
        return json.loads(re.sub(r"\\U([0-9a-fA-F]{8})", lambda found: chr(int(found.group(1), 16)), word))
    except ValueError:
        return None


class _Toml:
    """Statement by statement: a table header, or `key = value` with lists and inline tables inside the value."""

    def __init__(self, text: str):
        self.tokens = [found for found in TOML_TOKEN.finditer(text) if not found.group().startswith("#")]
        self.at = 0

    def peek(self) -> str:
        return self.tokens[self.at].group() if self.at < len(self.tokens) else ""

    def skip(self, *words: str) -> None:
        while self.peek() and self.peek() in words:
            self.at += 1

    def key(self, end: str) -> tuple:
        parts = []
        while self.peek() not in ("", end, "\n"):
            word = self.peek()
            if word != ".":
                parts.append(_toml_string(word) if word[0] in "\"'" else word)
            self.at += 1
        self.skip(end)
        return tuple(parts)

    def value(self, path: tuple) -> Iterator[Text]:
        word = self.peek()
        if word in ("[", "{"):
            self.at += 1
            close, index = ("]", 0) if word == "[" else ("}", None)
            self.skip("\n", ",")
            while self.peek() not in ("", close):
                before = self.at
                yield from self.value(path + (index,) if index is not None else path + self.key("="))
                index = index + 1 if index is not None else None
                self.skip("\n", ",")
                self.at += self.at == before  # something that is no value: go on behind it
            self.at += 1
            return
        if word[:1] in ('"', "'"):
            text = _toml_string(word)
            if text is not None:
                yield Text(path, text, *self.tokens[self.at].span())
            self.at += 1
            return
        while self.peek() not in ("", "\n", ",", "]", "}"):  # a number, a date, true or false
            self.at += 1

    def texts(self) -> Iterator[Text]:
        table: tuple = ()
        while self.peek():
            self.skip("\n")
            if self.peek() == "[":
                self.skip("[")
                table = self.key("]")
                self.skip("]")
            elif self.peek():
                before = self.at
                key = self.key("=")
                yield from self.value(table + key)
                self.at += self.at == before


def texts(text: str, toml: bool) -> list[Text]:
    """Every string value of the file. Raises ValueError when the file is not valid."""
    if toml:
        if tomllib:
            tomllib.loads(text)
        return list(_Toml(text).texts())
    return list(_json_texts(load_json(text)[1]))


def replace(text: str, changes: dict[Text, str], toml: bool) -> str:
    """The file with the given strings changed. Raises ValueError unless exactly these changed and it is still valid."""
    result = text
    for item in sorted(changes, key=lambda item: item.start, reverse=True):
        old, new = text[item.start:item.end], json.dumps(changes[item], ensure_ascii=False)
        if old[0] == "'" and "'" not in changes[item]:
            new = f"'{changes[item]}'"
        result = result[:item.start] + new + result[item.end:]
    wanted = [(item.path, changes.get(item, item.value)) for item in texts(text, toml)]
    if [(item.path, item.value) for item in texts(result, toml)] != wanted:
        raise ValueError("the change would touch something else")
    return result
