"""Runs the original helper_functions.py (web-arena-x/webarena, not part of this repository) for two tests: argv = path of
the original file, then the shop's address; stdin = a JSON list of [name, args...]; stdout = one JSON row per call. With a
page address and a browser channel after them, every call gets that page, opened with the Python client, as its first
argument (gitlab_*). The modules the file imports only for other helpers are replaced by empty ones; requests is the real
one where a shop is asked, and need not be installed for a page."""
import json
import sys
import types

source, shop, *page_and_channel = sys.argv[1:]


def module(name, **attributes):
    m = types.ModuleType(name)
    m.__dict__.update(attributes)
    sys.modules[name] = m


if page_and_channel:
    from playwright.sync_api import sync_playwright

    module("requests")
else:
    module("playwright")
    module("playwright.sync_api", CDPSession=object, Page=object)
module("browser_env")
module("browser_env.env_config", ACCOUNTS={"shopping_site_admin": {"username": "admin", "password": "admin1234"}}, GITLAB="", MAP="", REDDIT="", SHOPPING=shop, SHOPPING_ADMIN="", WIKIPEDIA="")
module("llms")
module("llms.providers")
module("llms.providers.openai_utils", generate_from_openai_chat_completion=None)

original = {"__name__": "helper_functions"}
with open(source, encoding="utf-8") as f:
    exec(compile(f.read(), source, "exec"), original)


def run(*first):
    rows = []
    for name, *args in json.load(sys.stdin):
        try:
            rows.append({"value": original[name](*first, *args)})
        except Exception as err:
            rows.append({"error": type(err).__name__})
    json.dump(rows, sys.stdout)


if page_and_channel:
    address, channel = page_and_channel
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(channel=channel, headless=True)
        page = browser.new_page()
        page.goto(address)
        run(page)
        browser.close()
else:
    run()
