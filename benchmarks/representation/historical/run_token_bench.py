#!/usr/bin/env python3
"""Reproducible Waymark snapshot token-reduction benchmark across realistic web fixtures.

Compares three representations of the same page state:
  1. raw_html          - Full raw HTML document bytes/text
  2. cleaned_a11y_tree - Script/style/hidden-stripped full DOM accessibility tree
  3. waymark_snapshot  - Waymark BrowserRuntime.ts capture() compact ref snapshot

Measures characters, lines, and exact tiktoken counts (cl100k_base & o200k_base).
"""

from __future__ import annotations

import csv
import json
import os
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Iterable
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
from bs4 import BeautifulSoup, Comment, NavigableString, Tag
import tiktoken

BASE_DIR = Path(__file__).resolve().parent
FIXTURES_DIR = BASE_DIR / "fixtures"
CSV_PATH = BASE_DIR / "results.csv"
PNG_PATH = BASE_DIR / "token_reduction.png"

# Exact constants from src/browser/BrowserRuntime.ts & AuditLog.ts
INTERACTIVE_SELECTOR = (
    'a[href],button,input,textarea,select,summary,'
    '[role="button"],[role="link"],[role="textbox"],[role="checkbox"],'
    '[role="radio"],[role="switch"],[role="tab"],[role="combobox"],'
    '[role="option"],[role="menuitem"],[role="slider"],'
    '[contenteditable="true"],[data-agent-challenge-handle]'
)

SECRET_HINT_RE = re.compile(
    r"(^|[^a-z])(pass(word|wd|code|phrase)?|pwd|pin|cvv2?|cvc2?|csc|otp|ssn)([^a-z]|$)"
    r"|card.?(number|num|no)|cc.?(num|csc|cvv|exp)|security.?code|one.?time"
    r"|verif(y|ication).?code|sms.?code|auth.?code|密码|口令|卡号|验证码|校验码|安全码|动态码",
    re.I,
)

SECRET_PARAM_RE = re.compile(
    r"pass|pwd|token|secret|api[-_]?key|apikey|access[-_]?key|auth|sig(nature)?$|session|sid$|ticket|otp|code$|credential",
    re.I,
)

GENERIC_ICON_TOKENS = {
    "icon", "icons", "iconfont", "ico", "i", "btn", "button", "buttons",
    "header", "toolbar", "nav", "navbar", "bar", "item", "link", "wrap",
    "wrapper", "container", "box", "svg", "img", "image", "sprite",
    "fa", "fas", "far", "fab", "fal", "fad", "fat", "solid", "regular",
    "light", "thin", "duotone", "brands", "sharp", "fw", "lg", "sm", "xs",
    "xl", "bi", "ri", "mdi", "ti", "la", "las", "lar", "lab", "el",
    "anticon", "glyphicon", "material", "symbols", "outlined", "round",
    "rounded", "filled", "fill", "outline", "line", "default", "primary",
    "secondary", "active", "small", "large", "mini", "inner", "outer",
    "main", "common", "global", "ui", "js", "is", "has",
}

ICON_CLASS_RE = re.compile(r"icon|btn|^(fa|fas|far|fab|bi|ri|mdi|ti|las|lar|lab)-", re.I)
VALUE_LIMIT = 60
FIXED_SNAPSHOT_UUID = "00000000-0000-4000-8000-000000000001"


@dataclass(frozen=True)
class ScenarioSpec:
    scenario_id: str
    scenario_name: str
    filename: str
    url: str


SCENARIOS: list[ScenarioSpec] = [
    ScenarioSpec(
        "search_list",
        "搜索结果列表页",
        "01_search_results.html",
        "https://catalog.example.edu/search?q=browser+agent&page=1",
    ),
    ScenarioSpec(
        "data_table",
        "企业后台数据表",
        "02_data_table.html",
        "https://erp.example.com/orders?status=pending&page=1",
    ),
    ScenarioSpec(
        "portal_article",
        "门户长文与评论",
        "03_portal_article.html",
        "https://tech.example.org/articles/waymark-behavior-benchmark",
    ),
    ScenarioSpec(
        "saas_form",
        "多字段动态表单",
        "04_saas_checkout_form.html",
        "https://app.example.io/onboarding/checkout?plan=pro",
    ),
    ScenarioSpec(
        "admin_dashboard",
        "复杂后台工作台",
        "05_admin_dashboard.html",
        "https://console.example.net/overview",
    ),
    ScenarioSpec(
        "invoice_workspace",
        "单据核对工作区",
        "06_invoice_workspace.html",
        "https://box1.qa1.example/app",
    ),
]


def _parse_style(style_text: str) -> dict[str, str]:
    out: dict[str, str] = {}
    for part in (style_text or "").split(";"):
        if ":" not in part:
            continue
        k, v = part.split(":", 1)
        out[k.strip().lower()] = v.strip().lower()
    return out


def _is_hidden_node(tag: Tag) -> bool:
    for node in [tag, *tag.parents]:
        if not isinstance(node, Tag) or node.name in ("[document]", "html", "body"):
            continue
        if node.has_attr("hidden"):
            return True
        if (node.get("aria-hidden") or "").strip().lower() == "true":
            return True
        style = _parse_style(node.get("style") or "")
        if style.get("display") == "none" or style.get("visibility") == "hidden":
            return True
        if "opacity" in style:
            try:
                if float(style["opacity"]) <= 0.05:
                    return True
            except ValueError:
                pass
        if node is tag:
            for dim in ("width", "height"):
                val = style.get(dim, "")
                m = re.match(r"^([0-9.]+)(px)?$", val)
                if m and float(m.group(1)) <= 1.0:
                    return True
        else:
            ov = " ".join(
                style.get(k, "") for k in ("overflow", "overflow-x", "overflow-y")
            )
            if "hidden" in ov or "clip" in ov:
                for dim in ("width", "height"):
                    val = style.get(dim, "")
                    m = re.match(r"^([0-9.]+)(px)?$", val)
                    if m and float(m.group(1)) <= 1.0:
                        return True
    return False


def _clean_text(text: str | None) -> str:
    return re.sub(r"\s+", " ", text or "").strip()[:180]


def _redact_url(raw_url: str) -> str:
    if not raw_url or ("?" not in raw_url and "#" not in raw_url):
        return raw_url
    try:
        parts = urlsplit(raw_url)
        query = [
            (k, "***" if SECRET_PARAM_RE.search(k) else v)
            for k, v in parse_qsl(parts.query, keep_blank_values=True)
        ]
        frag = parts.fragment
        if frag and "=" in frag:
            frag_pairs = [
                (k, "***" if SECRET_PARAM_RE.search(k) else v)
                for k, v in parse_qsl(frag, keep_blank_values=True)
            ]
            frag = urlencode(frag_pairs)
        return urlunsplit((parts.scheme, parts.netloc, parts.path, urlencode(query), frag))
    except Exception:
        return raw_url


def _link_label(href: str, page_url: str) -> str:
    masked = _redact_url(href)
    try:
        base = urlsplit(page_url)
        target = urlsplit(masked)
        if not target.scheme:
            return masked[:120]
        path = (target.path or "/") + (f"?{target.query}" if target.query else "")
        if target.scheme == base.scheme and target.netloc == base.netloc:
            return path[:120]
        return (target.netloc + ("" if path == "/" else path))[:120]
    except Exception:
        return masked[:120]


def _label_map(soup: BeautifulSoup) -> dict[str, str]:
    mapping: dict[str, str] = {}
    for lbl in soup.find_all("label"):
        for_id = (lbl.get("for") or "").strip()
        txt = _clean_text(lbl.get_text(" ", strip=True))
        if for_id and txt:
            mapping[for_id] = txt
    return mapping


def _label_of(el: Tag, soup: BeautifulSoup, for_labels: dict[str, str]) -> str:
    by = (el.get("aria-labelledby") or "").strip()
    if by:
        parts = []
        for ref_id in by.split():
            ref_el = soup.find(id=ref_id)
            if ref_el:
                parts.append(ref_el.get_text(" ", strip=True))
        txt = _clean_text(" ".join(parts))
        if txt:
            return txt
    el_id = (el.get("id") or "").strip()
    if el_id and el_id in for_labels:
        return for_labels[el_id]
    wrap = el.find_parent("label")
    if wrap:
        return _clean_text(wrap.get_text(" ", strip=True))
    return ""


def _name_of(el: Tag, soup: BeautifulSoup, for_labels: dict[str, str]) -> str:
    tag = el.name.lower()
    input_type = (el.get("type") or "text").strip().lower()
    raw = (
        el.get("aria-label")
        or _label_of(el, soup, for_labels)
        or el.get("title")
        or (
            (el.get("placeholder") or (el.get("value") if input_type in ("button", "submit", "reset") else ""))
            if tag == "input"
            else ""
        )
        or ("" if tag == "select" else el.get_text(" ", strip=True))
        or el.get("name")
        or ""
    )
    return _clean_text(raw)


def _from_content(el: Tag, depth: int = 0) -> str:
    if depth > 6:
        return ""
    parts: list[str] = []
    for child in el.children:
        if isinstance(child, Comment):
            continue
        if isinstance(child, NavigableString):
            parts.append(str(child))
            continue
        if not isinstance(child, Tag):
            continue
        if (child.get("aria-hidden") or "").strip().lower() == "true":
            continue
        aria = (child.get("aria-label") or "").strip()
        if aria:
            parts.append(aria)
            continue
        ctag = child.name.lower()
        if ctag == "img" or (ctag == "input" and (child.get("type") or "").lower() == "image"):
            parts.append(child.get("alt") if child.has_attr("alt") else (child.get("title") or ""))
            continue
        if ctag == "svg":
            title_el = child.find("title")
            parts.append((title_el.get_text(" ", strip=True) if title_el else "") or (child.get("title") or ""))
            continue
        inner = _from_content(child, depth + 1)
        parts.append(inner if inner.strip() else (child.get("title") or ""))
    return _clean_text(" ".join(parts))


def _words(token: str) -> str:
    spaced = re.sub(r"([a-z])([A-Z])", r"\1 \2", token).lower()
    parts = [
        w for w in re.split(r"[^a-z0-9\u00c0-\uffff]+", spaced)
        if w and w not in GENERIC_ICON_TOKENS and not re.match(r"^[0-9]+x?$", w)
    ]
    return " ".join(parts)


def _inferred_name(el: Tag, page_url: str) -> tuple[str, str | None]:
    tooltip_attrs = ("data-tooltip", "data-title", "data-original-title", "data-bs-original-title")
    candidates = [el, *el.select("[data-tooltip],[data-title],[data-original-title],[data-bs-original-title]")[:10]]
    for node in candidates:
        for attr in tooltip_attrs:
            hint = _clean_text(node.get(attr))
            if hint:
                return f"(tooltip: {hint})", None
    for use in el.select("use")[:5]:
        href = use.get("href") or use.get("xlink:href") or ""
        if "#" in href:
            w = _words(href.rsplit("#", 1)[-1])
            if w:
                return f"(icon: {w})", None
    for node in [*el.select("[class]")[:20], el]:
        classes = node.get("class") or []
        if isinstance(classes, str):
            classes = classes.split()
        for tok in classes:
            if ICON_CLASS_RE.search(tok):
                w = _words(tok)
                if w:
                    return f"(icon: {w})", None
    if el.name.lower() == "a":
        href = (el.get("href") or "").strip()
        if href.startswith(("http://", "https://", "/")):
            return "", href
    img = el if el.name.lower() in ("img", "input") else el.find("img")
    src = (img.get("src") or "").strip() if img else ""
    if src and not src.startswith("data:"):
        filename = src.split("?")[0].split("#")[0].rstrip("/").rsplit("/", 1)[-1]
        filename = _clean_text(re.sub(r"\.[a-z0-9]{2,5}$", "", filename, flags=re.I))
        if filename:
            return f"(image: {filename})", None
    return "", None


def _is_secret_field(el: Tag, soup: BeautifulSoup, for_labels: dict[str, str]) -> bool:
    input_type = (el.get("type") or "").strip().lower()
    if input_type in ("password", "file"):
        return True
    ac_tokens = (el.get("autocomplete") or "").lower().split()
    if any(t.startswith("cc-") or t == "one-time-code" or t.endswith("-password") for t in ac_tokens):
        return True
    haystack = " ".join(
        filter(
            None,
            [
                el.get("name"),
                el.get("id"),
                el.get("aria-label"),
                _label_of(el, soup, for_labels),
                el.get("placeholder"),
            ],
        )
    )
    return bool(SECRET_HINT_RE.search(haystack))


def _shown_value(val: str) -> str:
    if len(val) > VALUE_LIMIT:
        return json.dumps(val[:VALUE_LIMIT] + "…", ensure_ascii=False) + f" ({len(val)} chars)"
    return json.dumps(val, ensure_ascii=False)


def _state_of(el: Tag, soup: BeautifulSoup, for_labels: dict[str, str]) -> str:
    tag = el.name.lower()
    input_type = (el.get("type") or "text").strip().lower()
    if tag == "select":
        options = []
        selected = ""
        for opt in el.find_all("option"):
            if opt.has_attr("disabled"):
                continue
            label = _clean_text(opt.get("label") or opt.get_text(" ", strip=True))
            if label:
                options.append(label)
            if opt.has_attr("selected") and not selected:
                selected = label
        if not selected and options:
            selected = options[0]
        shown = ", ".join(json.dumps(o, ensure_ascii=False) for o in options[:15])
        if len(options) > 15:
            shown += f", +{len(options) - 15} more"
        return f" selected={json.dumps(selected, ensure_ascii=False)} options=[{shown}]"
    if tag == "input" and input_type in ("checkbox", "radio"):
        return " checked" if el.has_attr("checked") else " unchecked"
    if (tag == "input" and input_type not in ("button", "submit", "reset", "image")) or tag == "textarea":
        val = el.get("value") if tag == "input" else el.get_text()
        val = val or ""
        if not val.strip():
            return " empty"
        if _is_secret_field(el, soup, for_labels):
            return " filled (value hidden)"
        return f" filled value={_shown_value(val)}"
    expanded = el.get("aria-expanded")
    return f" expanded={expanded}" if expanded else ""


def serialize_waymark_snapshot(html_text: str, page_url: str) -> tuple[str, int, int]:
    """Serialize HTML using Waymark's BrowserRuntime.ts capture() rules."""
    soup = BeautifulSoup(html_text, "lxml")
    for_labels = _label_map(soup)
    title = _clean_text(soup.title.get_text() if soup.title else "")

    headings: list[str] = []
    for h in soup.select("h1,h2,h3"):
        if _is_hidden_node(h):
            continue
        h_name = _name_of(h, soup, for_labels)
        headings.append(f"{h.name.lower()}: {h_name}")
        if len(headings) >= 60:
            break

    lines = [
        f"Page: {title}",
        f"URL: {page_url}",
        f"Snapshot: {FIXED_SNAPSHOT_UUID}",
        "",
        *headings,
        "",
    ]

    seq = 0
    seen_ids: set[int] = set()
    for el in soup.select(INTERACTIVE_SELECTOR):
        if id(el) in seen_ids:
            continue
        seen_ids.add(id(el))
        tag = el.name.lower()
        input_type = (el.get("type") or "text").strip().lower()
        if tag == "input" and input_type == "hidden":
            continue
        if _is_hidden_node(el):
            # Styled checkbox/radio promotion to visible <label>
            promoted = False
            if tag == "input" and input_type in ("checkbox", "radio"):
                el_id = (el.get("id") or "").strip()
                lbl = soup.find("label", attrs={"for": el_id}) if el_id else el.find_parent("label")
                if lbl and not _is_hidden_node(lbl):
                    promoted = True
            if not promoted:
                continue

        seq += 1
        ref = f"e{seq}"
        grip = el.has_attr("data-agent-challenge-handle")
        role = el.get("role") or ("slider" if grip else (input_type if tag == "input" else tag))
        text_field = tag in ("select", "textarea") or (
            tag == "input" and input_type not in ("button", "submit", "reset", "image")
        )
        name = _name_of(el, soup, for_labels)
        if not name and not text_field:
            content = _clean_text((el.get("alt") if tag == "input" else "") or _from_content(el))
            if content:
                name = content
            else:
                inf_name, inf_link = _inferred_name(el, page_url)
                if inf_link:
                    name = f"(link: {_link_label(inf_link, page_url)})"
                else:
                    name = inf_name
        if grip and not name:
            name = "(challenge slider handle)"
        state = _state_of(el, soup, for_labels)
        lines.append(f"[ref={ref}] {role} {json.dumps(name, ensure_ascii=False)}{state}")

    return "\n".join(lines), seq, len(headings)


A11Y_ROLE_MAP = {
    "header": "banner",
    "nav": "navigation",
    "main": "main",
    "aside": "complementary",
    "footer": "contentinfo",
    "section": "region",
    "article": "article",
    "form": "form",
    "ul": "list",
    "ol": "list",
    "li": "listitem",
    "table": "table",
    "thead": "rowgroup",
    "tbody": "rowgroup",
    "tr": "row",
    "th": "columnheader",
    "td": "cell",
    "p": "paragraph",
    "blockquote": "blockquote",
    "pre": "code",
    "a": "link",
    "button": "button",
    "select": "combobox",
    "textarea": "textbox",
    "svg": "img",
    "img": "img",
    "label": "LabelText",
    "dialog": "dialog",
}


def serialize_cleaned_a11y_tree(html_text: str, page_url: str) -> str:
    """Serialize cleaned full DOM / standard Playwright-like accessibility tree text.

    Strips <script>, <style>, <noscript>, <template>, comments, and hidden subtrees,
    then walks the full visible hierarchy preserving structural roles, static text,
    table cells, full URLs/attributes, and unclipped option lists.
    """
    soup = BeautifulSoup(html_text, "lxml")
    for junk in soup.find_all(["script", "style", "noscript", "template"]):
        junk.decompose()
    for c in soup.find_all(string=lambda s: isinstance(s, Comment)):
        c.extract()

    for_labels = _label_map(soup)
    title = _clean_text(soup.title.get_text() if soup.title else "")
    out: list[str] = [f"RootWebArea {json.dumps(title, ensure_ascii=False)} url={page_url}"]

    body = soup.body or soup
    node_seq = 0

    def walk(node: Tag | NavigableString, depth: int) -> None:
        nonlocal node_seq
        indent = "  " * depth
        if isinstance(node, Comment):
            return
        if isinstance(node, NavigableString):
            txt = re.sub(r"\s+", " ", str(node)).strip()
            if txt:
                out.append(f"{indent}StaticText {json.dumps(txt, ensure_ascii=False)}")
            return
        if not isinstance(node, Tag):
            return
        if _is_hidden_node(node):
            return
        tag = node.name.lower()
        if tag == "input" and (node.get("type") or "").strip().lower() == "hidden":
            return

        role = node.get("role")
        if not role:
            if tag in ("h1", "h2", "h3", "h4", "h5", "h6"):
                role = f"heading[level={tag[1]}]"
            elif tag == "input":
                itype = (node.get("type") or "text").strip().lower()
                role = {
                    "checkbox": "checkbox",
                    "radio": "radio",
                    "submit": "button",
                    "button": "button",
                    "reset": "button",
                }.get(itype, "textbox")
            else:
                role = A11Y_ROLE_MAP.get(tag, "generic")

        if tag == "svg":
            node_seq += 1
            aria = _clean_text(node.get("aria-label") or (node.find("title").get_text() if node.find("title") else ""))
            cls = " ".join(node.get("class") or [])
            children_count = len(node.find_all(True))
            out.append(
                f"{indent}img#{node_seq} {json.dumps(aria or cls or 'svg', ensure_ascii=False)} primitives={children_count}"
            )
            return

        attrs: list[str] = []
        if tag == "a" and node.get("href"):
            attrs.append(f"url={node.get('href')}")
        if tag == "img":
            attrs.append(f"alt={json.dumps(node.get('alt') or '', ensure_ascii=False)}")
            if node.get("src"):
                attrs.append(f"src={node.get('src')}")
        if node.get("aria-label"):
            attrs.append(f"name={json.dumps(node.get('aria-label'), ensure_ascii=False)}")
        elif tag in ("button", "input", "select", "textarea"):
            lbl = _label_of(node, soup, for_labels) or node.get("placeholder") or node.get("name") or ""
            if lbl:
                attrs.append(f"name={json.dumps(lbl, ensure_ascii=False)}")
        if tag == "input":
            itype = (node.get("type") or "text").strip().lower()
            if itype in ("checkbox", "radio"):
                attrs.append("checked=true" if node.has_attr("checked") else "checked=false")
            elif itype == "password":
                val = node.get("value") or ""
                if val:
                    attrs.append(f"value={'*' * len(val)}")
            elif node.get("value") is not None:
                attrs.append(f"value={json.dumps(node.get('value'), ensure_ascii=False)}")
        elif tag == "textarea":
            val = node.get_text()
            if val.strip():
                attrs.append(f"value={json.dumps(val.strip(), ensure_ascii=False)}")
        elif tag == "select":
            opts = [o.get_text(" ", strip=True) for o in node.find_all("option") if not o.has_attr("disabled")]
            attrs.append(f"options={json.dumps(opts, ensure_ascii=False)}")

        node_seq += 1
        attr_str = (" " + " ".join(attrs)) if attrs else ""
        out.append(f"{indent}{role}#{node_seq}{attr_str}")

        if tag in ("select", "textarea"):
            return
        for child in node.children:
            walk(child, depth + 1)

    for child in body.children:
        walk(child, 1)
    return "\n".join(out)


def _nav_links_html(items: Iterable[tuple[str, str]]) -> str:
    return "".join(f'<a class="nav-link px-3 py-2 text-slate-700" href="{u}">{t}</a>' for t, u in items)


def build_fixtures(fixtures_dir: Path) -> None:
    fixtures_dir.mkdir(parents=True, exist_ok=True)

    # 1. Search Results Listing Page
    cards = []
    for i in range(1, 21):
        cards.append(
            f"""
            <article class="result-card border rounded-lg p-4 mb-3 bg-white shadow-sm" data-item-id="res-{1000+i}" data-rank="{i}">
              <div class="flex items-start justify-between">
                <div>
                  <h3 class="text-lg font-semibold"><a href="https://catalog.example.edu/paper/{1000+i}?utm_source=search&token=public{i}">基于受限语义快照的浏览器代理低开销执行框架 #{i}</a></h3>
                  <p class="text-xs text-slate-500 mt-1">作者：陈星宇，张伟，李敏 &middot; 2026 年 &middot; 引用 {12+i*3} &middot; IEEE/ACM 收录</p>
                </div>
                <button type="button" class="btn btn-icon bookmark-btn" data-tooltip="收藏文献 #{i}" aria-label="收藏文献 {i}">
                  <svg class="w-4 h-4" viewBox="0 0 16 16"><path d="M2 2h12v12l-6-4-6 4z"/></svg>
                </button>
              </div>
              <p class="text-sm text-slate-700 mt-2">针对大模型代理在网页自动化中直接传输完整 DOM 树导致上下文膨胀与推理延迟过高的问题，本文提出按可见性与可交互性双层裁剪的紧凑引用表示方法，在 20 组多步骤表单任务中显著降低输入 Token 开销并保留完整动作语义。</p>
              <div class="flex gap-2 mt-2">
                <span class="badge bg-slate-100 px-2 py-0.5 text-xs">Web Agent</span>
                <span class="badge bg-slate-100 px-2 py-0.5 text-xs">Token Reduction</span>
                <a class="text-xs text-blue-600" href="https://catalog.example.edu/pdf/{1000+i}.pdf">PDF 全文</a>
                <button type="button" class="text-xs text-slate-600">引用 BibTeX #{i}</button>
              </div>
            </article>
            """
        )
    filters = "".join(
        f'<label class="flex items-center gap-2 text-sm"><input type="checkbox" name="topic_{k}" {"checked" if k < 2 else ""}> <span>{lbl}</span></label>'
        for k, lbl in enumerate(["浏览器自动化", "大模型推理优化", "无障碍树压缩", "人机行为检测", "验证码识别", "Web 安全与审计", "跨站脚本隔离", "DOM 差分增量"])
    )
    pages = "".join(
        f'<a class="page-link px-2 py-1 border" href="https://catalog.example.edu/search?q=browser+agent&page={p}">{p}</a>'
        for p in range(1, 11)
    )
    f1 = f"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>学术检索结果：browser agent - 文献检索平台</title>
  <style>.hidden-panel{{display:none}}.badge{{border-radius:4px}}.result-card{{margin-bottom:12px}}</style>
</head>
<body class="bg-slate-50 font-sans">
  <header class="site-header bg-white border-b px-6 py-3 flex items-center justify-between">
    <a class="brand font-bold text-xl" href="/">ScholarIndex</a>
    <form class="search-bar flex gap-2" action="/search">
      <input type="text" name="q" value="browser agent" aria-label="检索关键词" placeholder="输入关键词、作者或 DOI">
      <select name="sort" aria-label="排序方式">
        <option value="rel" selected>相关度优先</option>
        <option value="time">最新发表</option>
        <option value="cite">引用次数最多</option>
      </select>
      <button type="submit">检索</button>
    </form>
    <nav aria-label="主导航">{_nav_links_html([("高级检索", "/advanced"), ("我的收藏", "/library"), ("引用追踪", "/alerts"), ("帮助中心", "/help")])}</nav>
  </header>
  <main class="container mx-auto grid grid-cols-12 gap-6 py-6">
    <aside class="col-span-3 bg-white p-4 rounded border">
      <h2>筛选条件</h2>
      <div class="space-y-2">{filters}</div>
      <div class="mt-4">
        <label for="year-from">起始年份</label>
        <input id="year-from" type="number" value="2023">
        <label for="year-to">结束年份</label>
        <input id="year-to" type="number" value="2027">
        <button type="button" id="apply-filter">应用筛选</button>
      </div>
      <div class="hidden-panel" style="display:none">
        <input type="text" name="internal_debug_token" value="hidden-value">
        <button type="button">隐藏调试按钮</button>
      </div>
    </aside>
    <section class="col-span-9">
      <h1>检索结果：共找到 1,284 篇“browser agent”相关文献</h1>
      <p class="text-sm text-slate-600 mb-4">当前显示第 1–20 条，按相关度排序。以下结果包含近五年顶会与预印本论文元数据。</p>
      {"".join(cards)}
      <nav aria-label="分页导航" class="pagination flex gap-2 mt-6">{pages}<a href="https://catalog.example.edu/search?q=browser+agent&page=2">下一页</a></nav>
    </section>
  </main>
  <footer class="border-t py-6 px-6 text-xs text-slate-500">
    <p>&copy; 2026 ScholarIndex 文献检索平台 &middot; 服务条款与隐私保护</p>
    <a href="/about">关于我们</a> <a href="/api-docs">开放 API</a> <a href="/privacy">隐私声明</a>
  </footer>
  <script id="__NEXT_DATA__" type="application/json">{json.dumps({"query": "browser agent", "total": 1284, "items": [{"id": 1000+i, "score": 0.99 - i*0.01, "tags": ["agent", "dom", "llm"]} for i in range(1, 30)]})}</script>
</body>
</html>"""
    (fixtures_dir / "01_search_results.html").write_text(f1, encoding="utf-8")

    # 2. Enterprise Data Table Page
    table_rows = []
    statuses = ["待审核", "已对账", "异常需复核", "已开票"]
    for i in range(1, 25):
        st = statuses[i % len(statuses)]
        table_rows.append(
            f"""
            <tr data-row-id="ORD-2026-{200+i}">
              <td><input type="checkbox" aria-label="选择订单 ORD-2026-{200+i}" {"checked" if i in (1, 3) else ""}></td>
              <td><a href="https://erp.example.com/orders/ORD-2026-{200+i}">ORD-2026-{200+i}</a></td>
              <td>华东电力物资第{i}采购中心</td>
              <td>2026-12-{(i%28)+1:02d} 14:{i%60:02d}</td>
              <td>CNY {(1280.50 + i * 347.25):,.2f}</td>
              <td><span class="status-pill">{st}</span></td>
              <td>张经理 / 财务复核组{(i%4)+1}</td>
              <td>
                <button type="button" class="btn btn-sm" data-tooltip="查看订单 ORD-2026-{200+i}" aria-label="查看 ORD-2026-{200+i}">查看</button>
                <button type="button" class="btn btn-sm fa-edit" data-tooltip="编辑订单 ORD-2026-{200+i}"></button>
                <button type="button" class="btn btn-sm text-red" aria-label="作废 ORD-2026-{200+i}">作废</button>
              </td>
            </tr>
            """
        )
    f2 = f"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>企业订单与对账明细表 - ERP 后台</title>
  <style>.modal-backdrop{{display:none}}.status-pill{{padding:2px 8px;border-radius:12px;background:#eef}}</style>
</head>
<body>
  <header class="topbar flex justify-between px-6 py-3 border-b">
    <a href="/dashboard">ERP 财务后台</a>
    <nav aria-label="顶部菜单">{_nav_links_html([("订单管理", "/orders"), ("发票核销", "/invoices"), ("供应商档案", "/vendors"), ("对账日志", "/audit")])}</nav>
  </header>
  <main class="p-6">
    <h1>待处理采购订单明细（共 248 条）</h1>
    <form class="filter-bar flex gap-3 my-4" action="/orders">
      <input type="text" name="keyword" placeholder="订单号/供应商名称" aria-label="关键字搜索">
      <select name="status" aria-label="订单状态">
        <option value="all">全部状态</option>
        <option value="pending" selected>待审核</option>
        <option value="reconciled">已对账</option>
        <option value="flagged">异常需复核</option>
      </select>
      <input type="date" name="start_date" value="2026-12-01" aria-label="开始日期">
      <input type="date" name="end_date" value="2026-12-09" aria-label="结束日期">
      <button type="submit">查询</button>
      <button type="button" id="export-csv">导出 CSV</button>
      <button type="button" id="batch-approve">批量审核通过</button>
    </form>
    <table class="w-full border-collapse">
      <thead>
        <tr>
          <th>选择</th><th>订单编号</th><th>采购单位</th><th>创建时间</th><th>含税金额</th><th>状态</th><th>经办人</th><th>操作</th>
        </tr>
      </thead>
      <tbody>{"".join(table_rows)}</tbody>
    </table>
    <nav aria-label="表格分页" class="mt-4">
      <a href="/orders?page=1">1</a> <a href="/orders?page=2">2</a> <a href="/orders?page=3">3</a> <a href="/orders?page=11">末页</a>
    </nav>
    <div id="edit-modal" class="modal-backdrop" style="display:none" aria-hidden="true">
      <h3>编辑订单弹窗</h3>
      <input type="text" name="modal_supplier"><input type="text" name="modal_amount"><button type="button">保存弹窗</button>
    </div>
  </main>
  <script>window.__ERP_TABLE_CACHE__ = {json.dumps([{"id": f"ORD-2026-{200+i}", "tax": 0.13, "audit": True} for i in range(1, 25)])};</script>
</body>
</html>"""
    (fixtures_dir / "02_data_table.html").write_text(f2, encoding="utf-8")

    # 3. Portal Long Article + Comments Page
    paras = []
    for idx in range(1, 17):
        paras.append(
            f"<p>第 {idx} 节讨论浏览器代理上下文压缩机制：在传统的感知-推理-行动（PRA）循环中，代理每执行一次点击或填写操作，都会重新获取整页 DOM 或完整无障碍树。然而，真实网页的静态正文、导航骨架、装饰容器、内联样式与隐藏弹窗往往占据超过 85% 的文本体积。通过将页面表示限定在可见可交互控件集合与一级至三级标题（h1–h3），并对输入值截断及敏感字段脱敏，浏览器执行层能够在不丢失任何交互引用（ref）定位能力的前提下，将单步输入上下文压缩至千 Token 量级以内。</p>"
        )
    toc = "".join(f'<li><a href="#sec-{k}">章节 {k}：执行层设计与实测分析</a></li>' for k in range(1, 7))
    related = "".join(f'<li><a href="https://tech.example.org/post/{500+k}">延伸阅读 {k}：MCP 浏览器安全隔离与审计实践</a></li>' for k in range(1, 11))
    comments = "".join(
        f'<div class="comment border-b py-3"><strong>读者 #{k}</strong><p>文中关于把鼠标轨迹和键盘时序下沉到能力插槽的设计非常务实，实测确实省掉了大量重试步骤。</p></div>'
        for k in range(1, 9)
    )
    f3 = f"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>深度技术解析：面向大模型 Agent 的低 Token 浏览器架构 - 技术门户</title>
  <style>body{{line-height:1.7}}.popup-ad{{display:none}}</style>
</head>
<body>
  <header class="portal-nav">
    <a href="/">TechPortal</a>
    <nav aria-label="频道导航">{_nav_links_html([("首页", "/"), ("大模型工程", "/llm"), ("系统架构", "/arch"), ("安全评测", "/sec"), ("开源项目", "/oss")])}</nav>
    <a href="/login">登录</a>
  </header>
  <main class="grid grid-cols-12 gap-8">
    <aside class="col-span-3">
      <h2>文章目录</h2>
      <ul>{toc}</ul>
    </aside>
    <article class="col-span-6">
      <nav aria-label="面包屑"><a href="/">首页</a> / <a href="/llm">大模型工程</a> / <span>正文</span></nav>
      <h1>面向大模型 Agent 的拟人化低 Token 消耗浏览器自动化系统</h1>
      <p class="meta">作者：陈星宇 &middot; 发布时间：2026-12-01 &middot; 阅读 18,420</p>
      <h2 id="sec-1">1. 研究背景与 PRA 循环开销瓶颈</h2>
      {"".join(paras[:6])}
      <h2 id="sec-2">2. 可见性裁剪与引用编号（Snapshot Ref）机制</h2>
      {"".join(paras[6:11])}
      <pre><code>[ref=e1] textbox "Email" empty
[ref=e2] button "Sign in to workspace"</code></pre>
      <h2 id="sec-3">3. 本地能力插槽与三级验证码流转</h2>
      {"".join(paras[11:])}
      <table class="summary-tbl">
        <thead><tr><th>模块</th><th>职责</th><th>模型上下文开销</th></tr></thead>
        <tbody>
          <tr><td>Snapshot 引擎</td><td>可见控件采集与引用编号</td><td>低（仅交互元素与 h1–h3）</td></tr>
          <tr><td>Pointer / Keyboard</td><td>贝塞尔轨迹与对数正态按键时长</td><td>零 Token（本地执行）</td></tr>
          <tr><td>Challenge Broker</td><td>本地 ddddocr 识别与人工接管</td><td>零 Token（答案不入上下文）</td></tr>
        </tbody>
      </table>
      <section class="actions my-4">
        <button type="button" aria-label="点赞文章">点赞 (428)</button>
        <button type="button" aria-label="收藏文章">收藏</button>
        <button type="button" aria-label="分享链接">分享</button>
      </section>
      <section id="comments">
        <h3>读者讨论（8）</h3>
        <form class="comment-form">
          <label for="comment-box">发表评论</label>
          <textarea id="comment-box" placeholder="写下你的实践经验或问题..."></textarea>
          <select name="topic_tag" aria-label="评论标签">
            <option value="arch" selected>架构讨论</option>
            <option value="perf">性能评测</option>
            <option value="sec">安全审计</option>
          </select>
          <button type="submit">提交评论</button>
        </form>
        {comments}
      </section>
    </article>
    <aside class="col-span-3">
      <h3>相关推荐</h3>
      <ul>{related}</ul>
    </aside>
  </main>
  <div class="popup-ad" aria-hidden="true"><input type="email" placeholder="订阅周刊"><button>订阅</button></div>
  <script>window.__ARTICLE_METRICS__ = {json.dumps({"views": 18420, "likes": 428, "sections": list(range(1, 17))})};</script>
</body>
</html>"""
    (fixtures_dir / "03_portal_article.html").write_text(f3, encoding="utf-8")

    # 4. Dynamic Multi-Field SaaS Onboarding & Checkout Form (inspired by AgentShield 22-field + secrets)
    countries = "".join(
        f'<option value="C{i:02d}" {"selected" if i == 1 else ""}>{name}</option>'
        for i, name in enumerate(
            [
                "United States", "China", "Singapore", "United Kingdom", "Canada",
                "Germany", "Japan", "Australia", "France", "Netherlands",
                "South Korea", "India", "Switzerland", "Sweden", "Norway",
                "Spain", "Italy", "Brazil", "Mexico", "Ireland",
                "New Zealand", "Belgium", "Austria", "Denmark", "Finland",
            ],
            1,
        )
    )
    hidden_dynamic = "".join(
        f'<div class="field-hidden" style="opacity:0;width:0;height:0;overflow:hidden"><label for="dyn_{i}">Dynamic Hidden Field {i}</label><input id="dyn_{i}" type="text" name="dyn_{i}"></div>'
        for i in range(1, 11)
    )
    f4 = f"""<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Workspace Pro Onboarding &amp; Checkout - SaaS Platform</title>
  <style>.sr-only{{position:absolute;width:1px;height:1px;overflow:hidden}}.field-hidden{{opacity:0;width:0;height:0}}</style>
</head>
<body>
  <header><a href="/">CloudFlow</a><nav aria-label="Checkout steps"><a href="/pricing">Pricing</a><a href="/docs">Docs</a><a href="/support">Support</a></nav></header>
  <main>
    <h1>Complete Your Workspace Setup</h1>
    <p>Fill in organization profile, security verification, and billing details to activate your monthly subscription.</p>
    <form id="onboarding-form" action="/checkout/confirm" method="post">
      <h2>1. Organization &amp; Contact</h2>
      <label for="full_name">Full Name</label><input id="full_name" type="text" name="full_name" value="Xingyu Chen">
      <label for="work_email">Work Email</label><input id="work_email" type="email" name="work_email" placeholder="you@company.com">
      <label for="phone">Phone Number</label><input id="phone" type="tel" name="phone" placeholder="+1 555 0100">
      <label for="company">Company Name</label><input id="company" type="text" name="company">
      <label for="country">Country / Region</label><select id="country" name="country">{countries}</select>
      <label for="state">State / Province</label><input id="state" type="text" name="state" placeholder="California">
      <label for="city">City</label><input id="city" type="text" name="city" placeholder="San Francisco">
      <label for="role">Team Role</label>
      <select id="role" name="role">
        <option value="eng" selected>Engineering</option>
        <option value="sec">Security &amp; Compliance</option>
        <option value="ops">Operations</option>
        <option value="exec">Leadership</option>
      </select>

      <h2>2. Account Security &amp; Verification</h2>
      <label for="acct_pwd">Account Password</label><input id="acct_pwd" type="password" name="password" value="SuperSecretPass!2026">
      <label for="otp_code">Email Verification Code (OTP)</label><input id="otp_code" type="text" autocomplete="one-time-code" name="otp_code" value="849201">

      <h2>3. Billing &amp; Payment</h2>
      <label><input type="radio" name="billing_cycle" value="monthly" checked> Monthly ($19 / seat)</label>
      <label><input type="radio" name="billing_cycle" value="annual"> Annual ($180 / seat, save 20%)</label>
      <label for="card_num">Card Number</label><input id="card_num" type="text" autocomplete="cc-number" name="card_number" value="4242424242424242">
      <label for="card_exp">Expiration (MM/YY)</label><input id="card_exp" type="text" autocomplete="cc-exp" name="cc_exp" value="12/29">
      <label for="card_cvv">Security Code (CVV)</label><input id="card_cvv" type="text" autocomplete="cc-csc" name="cvv" value="731">
      <label for="notes">Deployment Notes</label><textarea id="notes" name="notes">Provision EU/US low-latency region with SOC2 audit logging enabled for 12 engineers and automated invoice export weekly.</textarea>

      <label><input type="checkbox" name="tos_agree" checked> I agree to the Terms of Service and Data Processing Addendum</label>
      <label><input type="checkbox" name="product_updates"> Receive release changelog emails</label>

      {hidden_dynamic}
      <input type="hidden" name="csrf_token" value="csrf_abc123def456">
      <div class="actions">
        <button type="button" id="save-draft">Save Draft</button>
        <button type="submit" id="submit-order">Activate Pro Plan</button>
      </div>
    </form>
  </main>
  <script>window.__FORM_SCHEMA__ = {json.dumps({"fields": [f"field_{i}" for i in range(1, 32)], "rules": ["progressive", "masked_secrets"]})};</script>
</body>
</html>"""
    (fixtures_dir / "04_saas_checkout_form.html").write_text(f4, encoding="utf-8")

    # 5. Complex Admin Dashboard DOM (sidebar + KPI + inline SVG charts + icon buttons)
    sidebar_links = "".join(
        f'<li><a href="/console/{slug}">{name}</a></li>'
        for slug, name in [
            ("overview", "运行总览"), ("agents", "Agent 会话"), ("tasks", "调度任务"),
            ("snapshots", "快照缓存"), ("challenges", "验证码队列"), ("ocr", "本地 OCR 节点"),
            ("audit", "审计账本"), ("policies", "权限策略"), ("quotas", "额度监控"),
            ("models", "模型路由"), ("plugins", "能力插槽插件"), ("webhooks", "Webhook 事件"),
            ("tokens", "Token 统计"), ("latency", "时延分布"), ("errors", "异常诊断"),
            ("settings", "系统设置"),
        ]
    )
    svg_bars = "".join(
        f'<rect x="{20 + i*26}" y="{140 - i*7}" width="18" height="{i*7 + 20}" fill="#1baf7a"/><text x="{22 + i*26}" y="175">D{i}</text>'
        for i in range(1, 15)
    )
    alerts = "".join(
        f"""<div class="alert-row flex items-center justify-between py-2 border-b">
          <div><span class="font-medium">Worker-{i:02d}</span> <span class="text-xs text-slate-500">完成任务 #T-{800+i} · 节省 Token 91.{i%9}%</span></div>
          <div>
            <button type="button" class="btn btn-icon fa-eye" data-tooltip="检查审计记录 #T-{800+i}"></button>
            <button type="button" class="btn btn-icon fa-rotate" data-tooltip="重试任务 #T-{800+i}"></button>
          </div>
        </div>"""
        for i in range(1, 13)
    )
    f5 = f"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>Agent 调度与 Token 监控工作台 - 控制台</title>
  <style>.drawer-hidden{{visibility:hidden}}</style>
</head>
<body>
  <div class="layout flex">
    <aside class="sidebar w-64 border-r p-4">
      <button type="button" aria-expanded="true" aria-label="折叠导航栏">导航分组</button>
      <nav aria-label="侧边菜单"><ul>{sidebar_links}</ul></nav>
    </aside>
    <main class="flex-1 p-6">
      <header class="flex justify-between items-center mb-6">
        <h1>集群运行时总览</h1>
        <div class="toolbar flex gap-2">
          <input type="search" placeholder="过滤任务 ID 或 Agent..." aria-label="过滤运行日志">
          <select aria-label="时间窗口">
            <option value="1h">最近 1 小时</option>
            <option value="24h" selected>最近 24 小时</option>
            <option value="7d">最近 7 天</option>
          </select>
          <button type="button" class="btn btn-icon fa-download" data-tooltip="导出监控报表"></button>
          <button type="button" aria-label="刷新面板">刷新</button>
          <button type="button" aria-label="暂停全部自动化">暂停 AI</button>
        </div>
      </header>
      <section class="kpi-grid grid grid-cols-4 gap-4 mb-6">
        <div class="card"><h2>活跃浏览器会话</h2><p class="num">24</p><p class="desc">较昨日 +14%</p></div>
        <div class="card"><h2>24h 平均 Token 降耗</h2><p class="num">93.4%</p><p class="desc">对比全量 A11y 树</p></div>
        <div class="card"><h2>本地 OCR 命中率</h2><p class="num">88.2%</p><p class="desc">零模型 Token 泄露</p></div>
        <div class="card"><h2>审计账本完整性</h2><p class="num">100%</p><p class="desc">SHA-256 逐帧校验</p></div>
      </section>
      <section class="charts mb-6">
        <h3>近 14 日上下文 Token 节省趋势</h3>
        <svg width="460" height="200" aria-label="Token savings trend chart">{svg_bars}<path d="M20 130 L80 110 L140 95 L200 80 L260 65 L320 45 L380 30" stroke="#2a78d6" fill="none"/></svg>
      </section>
      <section class="feed">
        <h3>近期任务审计回执</h3>
        {alerts}
      </section>
    </main>
  </div>
  <div class="drawer-hidden" style="visibility:hidden">
    <button type="button">隐藏抽屉操作</button><a href="/hidden">隐藏链接</a>
  </div>
  <script>window.__DASHBOARD_STATE__ = {json.dumps({"series": list(range(14)), "nodes": [f"node-{i}" for i in range(1, 20)]})};</script>
</body>
</html>"""
    (fixtures_dir / "05_admin_dashboard.html").write_text(f5, encoding="utf-8")

    # 6. Realistic Invoice2Excel Workspace DOM
    file_items = "".join(
        f'<button type="button" class="file-item {"active" if i == 1 else ""}">invoice_{202600+i}.pdf (2 pages · PASS)</button>'
        for i in range(1, 9)
    )
    line_rows = "".join(
        f"""<tr>
          <td><input type="text" aria-label="Line {i} description" value="Cloud GPU compute node hours tier-{i} (monthly usage)"></td>
          <td><input type="text" aria-label="Line {i} quantity" value="{i * 2}.00"></td>
          <td><input type="text" aria-label="Line {i} unit price" value="45.00"></td>
          <td><input type="text" aria-label="Line {i} amount" value="{i * 90:.2f}"></td>
        </tr>"""
        for i in range(1, 13)
    )
    f6 = f"""<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Invoice2Excel Workspace - Review &amp; Export</title>
  <style>.dialog-hidden{{display:none}}</style>
</head>
<body>
  <header class="site-header">
    <a class="brand" href="/">Invoice2Excel</a>
    <nav aria-label="Main navigation">
      <a href="/#how">How it works</a>
      <a href="/pricing">Pricing</a>
      <a href="/privacy">Privacy</a>
      <a href="/app">Open workspace</a>
    </nav>
  </header>
  <main id="main" class="workspace">
    <h1>From PDF to ready-to-review.</h1>
    <div class="toolbar">
      <p class="muted">Pro Plan · 34 / 200 pages used this period</p>
      <button type="button" id="portal">Manage subscription</button>
      <button type="button" id="logout">Sign out</button>
    </div>
    <form id="upload-form" class="upload-box">
      <h2>Your next batch starts here.</h2>
      <label for="files">PDF files</label><input id="files" type="file" multiple>
      <label for="kind">Document type</label>
      <select id="kind">
        <option value="auto" selected>Auto-detect</option>
        <option value="invoice">Invoices</option>
        <option value="statement">Bank statements</option>
      </select>
      <button type="submit" id="upload-submit">Extract &amp; check</button>
    </form>
    <div class="review-toolbar">
      <h2>Review your batch</h2>
      <button type="button" id="export-xlsx">Export XLSX</button>
      <button type="button" id="export-csv">Export CSV (ZIP)</button>
    </div>
    <div class="review-layout">
      <aside class="file-rail" aria-label="Processed files">{file_items}</aside>
      <section class="editor">
        <h3>Invoice Header Fields</h3>
        <div class="fields-grid">
          <label for="f_supplier">Supplier</label><input id="f_supplier" type="text" value="Harbor Cloud Computing Studio LLC">
          <label for="f_invno">Invoice Number</label><input id="f_invno" type="text" value="INV-2026-0842">
          <label for="f_date">Invoice Date</label><input id="f_date" type="text" value="2026-12-08">
          <label for="f_currency">Currency</label><input id="f_currency" type="text" value="USD">
          <label for="f_sub">Subtotal</label><input id="f_sub" type="text" value="7020.00">
          <label for="f_tax">Tax</label><input id="f_tax" type="text" value="702.00">
          <label for="f_total">Total</label><input id="f_total" type="text" value="7722.00">
        </div>
        <h3>Line Items (12)</h3>
        <table>
          <thead><tr><th>Description</th><th>Qty</th><th>Unit Price</th><th>Amount</th></tr></thead>
          <tbody>{line_rows}</tbody>
        </table>
        <div class="checks">
          <p class="pass">PASS · Subtotal (7020.00) + Tax (702.00) = Total (7722.00)</p>
          <p class="pass">PASS · Sum of 12 line items (7020.00) matches Subtotal</p>
        </div>
      </section>
    </div>
    <dialog class="dialog-hidden" style="display:none" aria-hidden="true">
      <h2>Source Excerpt</h2>
      <pre>Page 1 raw text excerpt...</pre>
      <button type="button">Close</button>
    </dialog>
  </main>
  <footer><a href="/privacy">Privacy</a> <a href="/terms">Terms</a></footer>
</body>
</html>"""
    (fixtures_dir / "06_invoice_workspace.html").write_text(f6, encoding="utf-8")


def run_benchmark() -> tuple[list[dict], dict[str, dict]]:
    ensure_dir = FIXTURES_DIR
    build_fixtures(ensure_dir)

    enc_cl100k = tiktoken.get_encoding("cl100k_base")
    enc_o200k = tiktoken.get_encoding("o200k_base")

    rows: list[dict] = []
    totals: dict[str, dict[str, int]] = {
        r: {"chars": 0, "lines": 0, "tokens_cl100k": 0, "tokens_o200k": 0, "refs": 0, "headings": 0}
        for r in ("raw_html", "cleaned_a11y_tree", "waymark_snapshot")
    }

    for sc in SCENARIOS:
        html_text = (FIXTURES_DIR / sc.filename).read_text(encoding="utf-8")
        a11y_text = serialize_cleaned_a11y_tree(html_text, sc.url)
        wm_text, ref_count, heading_count = serialize_waymark_snapshot(html_text, sc.url)

        repr_map = {
            "raw_html": html_text,
            "cleaned_a11y_tree": a11y_text,
            "waymark_snapshot": wm_text,
        }
        metrics: dict[str, dict[str, int]] = {}
        for rname, text in repr_map.items():
            c_cnt = len(text)
            l_cnt = len(text.splitlines())
            t_100 = len(enc_cl100k.encode(text))
            t_200 = len(enc_o200k.encode(text))
            metrics[rname] = {
                "chars": c_cnt,
                "lines": l_cnt,
                "tokens_cl100k": t_100,
                "tokens_o200k": t_200,
            }
            totals[rname]["chars"] += c_cnt
            totals[rname]["lines"] += l_cnt
            totals[rname]["tokens_cl100k"] += t_100
            totals[rname]["tokens_o200k"] += t_200
            if rname == "waymark_snapshot":
                totals[rname]["refs"] += ref_count
                totals[rname]["headings"] += heading_count

        raw_100 = metrics["raw_html"]["tokens_cl100k"]
        a11y_100 = metrics["cleaned_a11y_tree"]["tokens_cl100k"]
        raw_200 = metrics["raw_html"]["tokens_o200k"]
        a11y_200 = metrics["cleaned_a11y_tree"]["tokens_o200k"]

        for rname in ("raw_html", "cleaned_a11y_tree", "waymark_snapshot"):
            m = metrics[rname]
            rows.append(
                {
                    "scenario_id": sc.scenario_id,
                    "scenario_name": sc.scenario_name,
                    "representation": rname,
                    "chars": m["chars"],
                    "lines": m["lines"],
                    "tokens_cl100k": m["tokens_cl100k"],
                    "tokens_o200k": m["tokens_o200k"],
                    "reduction_vs_raw_cl100k_pct": round((1.0 - m["tokens_cl100k"] / raw_100) * 100.0, 2),
                    "reduction_vs_a11y_cl100k_pct": round((1.0 - m["tokens_cl100k"] / a11y_100) * 100.0, 2),
                    "reduction_vs_raw_o200k_pct": round((1.0 - m["tokens_o200k"] / raw_200) * 100.0, 2),
                    "reduction_vs_a11y_o200k_pct": round((1.0 - m["tokens_o200k"] / a11y_200) * 100.0, 2),
                    "interactive_refs": ref_count if rname == "waymark_snapshot" else "",
                    "headings": heading_count if rname == "waymark_snapshot" else "",
                }
            )

    tot_raw_100 = totals["raw_html"]["tokens_cl100k"]
    tot_a11y_100 = totals["cleaned_a11y_tree"]["tokens_cl100k"]
    tot_raw_200 = totals["raw_html"]["tokens_o200k"]
    tot_a11y_200 = totals["cleaned_a11y_tree"]["tokens_o200k"]
    for rname in ("raw_html", "cleaned_a11y_tree", "waymark_snapshot"):
        t = totals[rname]
        rows.append(
            {
                "scenario_id": "total_all",
                "scenario_name": "6 场景合计",
                "representation": rname,
                "chars": t["chars"],
                "lines": t["lines"],
                "tokens_cl100k": t["tokens_cl100k"],
                "tokens_o200k": t["tokens_o200k"],
                "reduction_vs_raw_cl100k_pct": round((1.0 - t["tokens_cl100k"] / tot_raw_100) * 100.0, 2),
                "reduction_vs_a11y_cl100k_pct": round((1.0 - t["tokens_cl100k"] / tot_a11y_100) * 100.0, 2),
                "reduction_vs_raw_o200k_pct": round((1.0 - t["tokens_o200k"] / tot_raw_200) * 100.0, 2),
                "reduction_vs_a11y_o200k_pct": round((1.0 - t["tokens_o200k"] / tot_a11y_200) * 100.0, 2),
                "interactive_refs": t["refs"] if rname == "waymark_snapshot" else "",
                "headings": t["headings"] if rname == "waymark_snapshot" else "",
            }
        )

    fieldnames = [
        "scenario_id", "scenario_name", "representation",
        "chars", "lines", "tokens_cl100k", "tokens_o200k",
        "reduction_vs_raw_cl100k_pct", "reduction_vs_a11y_cl100k_pct",
        "reduction_vs_raw_o200k_pct", "reduction_vs_a11y_o200k_pct",
        "interactive_refs", "headings",
    ]
    with CSV_PATH.open("w", encoding="utf-8-sig", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=fieldnames)
        writer.writeheader()
        writer.writerows(rows)

    return rows, totals


def plot_results(rows: list[dict]) -> None:
    plt.rcParams["font.sans-serif"] = ["Microsoft YaHei", "SimHei", "Noto Sans SC", "DejaVu Sans"]
    plt.rcParams["axes.unicode_minus"] = False

    sc_labels = [sc.scenario_name for sc in SCENARIOS]
    by_key = {(r["scenario_id"], r["representation"]): r for r in rows}

    raw_vals = [by_key[(sc.scenario_id, "raw_html")]["tokens_cl100k"] for sc in SCENARIOS]
    a11y_vals = [by_key[(sc.scenario_id, "cleaned_a11y_tree")]["tokens_cl100k"] for sc in SCENARIOS]
    wm_vals = [by_key[(sc.scenario_id, "waymark_snapshot")]["tokens_cl100k"] for sc in SCENARIOS]

    red_raw = [by_key[(sc.scenario_id, "waymark_snapshot")]["reduction_vs_raw_cl100k_pct"] for sc in SCENARIOS]
    red_a11y = [by_key[(sc.scenario_id, "waymark_snapshot")]["reduction_vs_a11y_cl100k_pct"] for sc in SCENARIOS]
    red_raw.append(by_key[("total_all", "waymark_snapshot")]["reduction_vs_raw_cl100k_pct"])
    red_a11y.append(by_key[("total_all", "waymark_snapshot")]["reduction_vs_a11y_cl100k_pct"])

    fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(14.8, 5.8), dpi=240)
    fig.patch.set_facecolor("#ffffff")

    # Left panel: log-scale Token counts per scenario
    x = list(range(len(SCENARIOS)))
    w = 0.27
    bars1 = ax1.bar([i - w for i in x], raw_vals, w, label="原始 HTML", color="#7c8798")
    bars2 = ax1.bar(x, a11y_vals, w, label="清洗全量 A11y 树", color="#2a78d6")
    bars3 = ax1.bar([i + w for i in x], wm_vals, w, label="Waymark 语义快照", color="#1baf7a")

    ax1.set_yscale("log")
    ax1.set_ylim(100, max(raw_vals) * 8.0)
    ax1.set_xticks(x)
    ax1.set_xticklabels(sc_labels, rotation=16, ha="right", fontsize=9.0)
    ax1.set_ylabel("Token 数（cl100k_base，对数刻度）", fontsize=9.5)
    ax1.set_title("(a) 6 类网页单步输入 Token 开销对比", fontsize=11, pad=26)
    ax1.grid(axis="y", color="#eceff3", lw=0.7)
    ax1.set_axisbelow(True)
    for sp in ("top", "right"):
        ax1.spines[sp].set_visible(False)
    for bars, color in ((bars1, "#4a5568"), (bars2, "#1f5da8"), (bars3, "#128058")):
        for b in bars:
            val = int(b.get_height())
            ax1.text(
                b.get_x() + b.get_width() / 2,
                val * 1.15,
                f"{val:,}",
                ha="center",
                va="bottom",
                fontsize=7.2,
                color=color,
                rotation=45,
            )
    ax1.legend(
        frameon=False,
        fontsize=8.5,
        loc="upper center",
        bbox_to_anchor=(0.5, 1.09),
        ncol=3,
    )

    # Right panel: Token reduction %
    x2_labels = [*sc_labels, "6 场景合计"]
    x2 = list(range(len(x2_labels)))
    w2 = 0.34
    rb1 = ax2.bar([i - w2 / 2 for i in x2], red_raw, w2, label="较原始 HTML 降耗 (%)", color="#1baf7a")
    rb2 = ax2.bar([i + w2 / 2 for i in x2], red_a11y, w2, label="较清洗全量 A11y 树降耗 (%)", color="#eda100")

    ax2.set_ylim(0, 118)
    ax2.set_xticks(x2)
    ax2.set_xticklabels(x2_labels, rotation=16, ha="right", fontsize=9.0)
    ax2.set_ylabel("Token 降耗比例 (%)", fontsize=9.5)
    ax2.set_title("(b) Waymark 紧凑快照相对降耗比例", fontsize=11, pad=26)
    ax2.grid(axis="y", color="#eceff3", lw=0.7)
    ax2.set_axisbelow(True)
    for sp in ("top", "right"):
        ax2.spines[sp].set_visible(False)
    for bars, color in ((rb1, "#128058"), (rb2, "#a36b00")):
        for b in bars:
            val = b.get_height()
            ax2.text(
                b.get_x() + b.get_width() / 2,
                val + 1.5,
                f"{val:.1f}%",
                ha="center",
                va="bottom",
                fontsize=7.6,
                color=color,
                rotation=25,
            )
    ax2.legend(
        frameon=False,
        fontsize=8.5,
        loc="upper center",
        bbox_to_anchor=(0.5, 1.09),
        ncol=2,
    )

    fig.tight_layout(pad=1.8)
    fig.savefig(PNG_PATH, dpi=240)
    plt.close(fig)


def main() -> None:
    rows, totals = run_benchmark()
    plot_results(rows)
    print(f"Wrote {CSV_PATH} ({len(rows)} rows) and {PNG_PATH}")
    for r in rows:
        if r["scenario_id"] == "total_all":
            print(
                f"TOTAL {r['representation']}: chars={r['chars']:,} lines={r['lines']:,} "
                f"cl100k={r['tokens_cl100k']:,} o200k={r['tokens_o200k']:,} "
                f"red_raw_100k={r['reduction_vs_raw_cl100k_pct']}% red_a11y_100k={r['reduction_vs_a11y_cl100k_pct']}%"
            )


if __name__ == "__main__":
    main()
