"""Reference run of the official WebArena evaluators in Python, for the differential test of the TypeScript port.

Review r8 §3: the port scored correct end pages 0 in a real browser because of how it called page.evaluate, and the
recorded-page vectors did not show it. This script runs the original evaluator logic with the Python Playwright client
on a real page, so benchmarks/ablation/test/ablation_r8_official.test.ts can compare score, navigation and side effects with the port on
the same local static pages.

What it is: a transcription of web-arena-x/webarena@dce04686a56253aefba7b18a4fa0937cf1dc987b
evaluation_harness/evaluators.py (StringEvaluator, URLEvaluator, HTMLContentEvaluator, EvaluatorComb,
evaluator_router; lines 71-374) and helper_functions.py reddit_get_post_url (lines 97-112), Apache License 2.0,
Copyright the WebArena authors. Changes: the config comes from stdin instead of a file; the trajectory is reduced to the
last action's answer; beartype decorators are dropped; NLTK is imported only when a one-character must_include needs it;
the language-model helpers (llm_fuzzy_match, llm_ua_match) and the live-site helpers are not available (a call raises,
as a missing helper would); the page is a fresh Playwright page that is first sent to the termination URL; class docstrings, the comments of the N/A branch and two
commented-out print calls are left out. The statements of every evaluation function are otherwise the original's, line for line.
Checked with playwright-python 1.65.3 (it still sends isFunction=None, as 1.32.1 does); the pinned 1.32.1 client is
the Docker-day reference.

Input (stdin, JSON): {"eval": {...}, "intent": "", "answer": "", "final_url": "...", "channel": "msedge"|null,
"executable": null|"path"}. Output (stdout, JSON): {"score": float|null, "error": str|null, "url": str,
"playwright": version}. Run it isolated: python -I pyref_official.py < input.json
"""

import collections
import html
import json
import sys
import time
import urllib.parse
from urllib.parse import urlparse


def reddit_get_post_url(url: str) -> str:
    """Get the post url"""
    # Url is http://domain/f/subreddit/post_id/...
    # get domain, subreddit, post_id
    domain = urlparse(url).netloc
    tok_url = urlparse(url).path.split("/")
    # not a valid post/comment url, return the url as is
    if len(tok_url) < 4:
        return url
    if tok_url[1] != "f":
        return url
    subreddit = urlparse(url).path.split("/")[2]
    post_id = urlparse(url).path.split("/")[3]
    scheme = urlparse(url).scheme
    post_url = f"{scheme}://{domain}/f/{subreddit}/{post_id}/"
    return post_url


def word_tokenize(text):
    from nltk.tokenize import word_tokenize as nltk_word_tokenize

    return nltk_word_tokenize(text)


def llm_fuzzy_match(pred, reference, question):
    raise RuntimeError("llm_fuzzy_match is not available in the reference run")


def llm_ua_match(pred, reference, question):
    raise RuntimeError("llm_ua_match is not available in the reference run")


class StringEvaluator:
    @staticmethod
    def clean_answer(answer: str) -> str:
        answer = answer.strip()
        if answer.startswith("'") and answer.endswith("'"):
            answer = answer[1:-1]
        elif answer.startswith('"') and answer.endswith('"'):
            answer = answer[1:-1]
        return answer.lower()

    @staticmethod
    def exact_match(ref: str, pred: str) -> float:
        return float(
            StringEvaluator.clean_answer(pred)
            == StringEvaluator.clean_answer(ref)
        )

    @staticmethod
    def must_include(ref: str, pred: str, tokenize: bool = False) -> float:
        clean_ref = StringEvaluator.clean_answer(ref)
        clean_pred = StringEvaluator.clean_answer(pred)
        # tokenize the answer if the ref is a single word
        # prevent false positive (e.g, 0)
        if (
            tokenize
            and len(clean_ref) == 1
            and len(word_tokenize(clean_ref)) == 1
        ):
            tok_pred = word_tokenize(clean_pred)
            return float(clean_ref in tok_pred)
        else:
            return float(clean_ref in clean_pred)

    @staticmethod
    def fuzzy_match(ref: str, pred: str, intent: str) -> float:
        return llm_fuzzy_match(pred, ref, intent)

    @staticmethod
    def ua_match(ref: str, pred: str, intent: str) -> float:
        return llm_ua_match(pred, ref, intent)

    def __call__(self, last_action, configs, page) -> float:
        pred = self.clean_answer(last_action["answer"])

        score = 1.0
        for approach, value in configs["eval"]["reference_answers"].items():
            match approach:
                case "exact_match":
                    score *= self.exact_match(ref=value, pred=pred)

                case "must_include":
                    assert isinstance(value, list)
                    for must_value in value:
                        score *= self.must_include(
                            ref=must_value,
                            pred=pred,
                            tokenize=(len(value) == 1),
                        )
                case "fuzzy_match":
                    intent = configs["intent"]
                    if value == "N/A":
                        score *= self.exact_match(ref=value, pred=pred)
                        if score != 1:
                            score = 1.0 * self.ua_match(
                                intent=configs["intent"],
                                ref=configs["eval"]["string_note"],
                                pred=pred,
                            )
                    else:
                        assert isinstance(value, list)
                        for reference in value:
                            score *= self.fuzzy_match(
                                ref=reference, pred=pred, intent=intent
                            )
        return score


class URLEvaluator:
    def __call__(self, last_action, configs, page) -> float:
        def clean_url(url: str) -> str:
            url = str(url)
            url = url.rstrip("/")
            return url

        def parse_url(url: str) -> tuple[str, dict[str, list[str]]]:
            """Parse a URL into its base, path, and query components."""
            parsed_url = urllib.parse.urlparse(url)
            base_path = parsed_url.netloc + parsed_url.path
            query = urllib.parse.parse_qs(parsed_url.query)
            return base_path, query

        def parse_urls(
            urls: list[str],
        ) -> tuple[list[str], dict[str, set[str]]]:
            """Parse a list of URLs."""
            base_paths = []
            queries = collections.defaultdict(set)
            for url in urls:
                base_path, query = parse_url(url)
                base_paths.append(base_path)
                for k, v in query.items():
                    queries[k].update(v)
            return base_paths, queries

        pred = clean_url(page.url)
        ref_urls = configs["eval"]["reference_url"].split(" |OR| ")
        ref_urls = [clean_url(url) for url in ref_urls]
        matching_rule = configs["eval"].get("url_note", "GOLD in PRED")
        if matching_rule == "GOLD in PRED":
            ref_base_paths, ref_queries = parse_urls(ref_urls)
            pred_base_paths, pred_query = parse_url(pred)

            base_score = float(
                any(
                    [
                        ref_base_path in pred_base_paths
                        for ref_base_path in ref_base_paths
                    ]
                )
            )
            query_score = 1.0
            for k, possible_values in ref_queries.items():
                query_score *= float(
                    any(
                        possible_ref_value in pred_query.get(k, [])
                        for possible_ref_value in possible_values
                    )
                )
            score = base_score * query_score

        else:
            raise ValueError(f"Unknown matching rule: {matching_rule}")

        return score


class HTMLContentEvaluator:
    def __call__(self, last_action, configs, page) -> float:
        targets = configs["eval"]["program_html"]

        score = 1.0
        for target in targets:
            target_url: str = target["url"]  # which url to check
            if target_url.startswith("func"):
                func = target_url.split("func:")[1]
                func = func.replace("__last_url__", page.url)
                target_url = eval(func)

            locator: str = target["locator"]  # js element locator

            # navigate to that url
            if target_url != "last":
                page.goto(target_url)
                time.sleep(3)  # TODO [shuyanzh]: fix this hard-coded sleep

            # empty, use the full page
            if not locator.strip():
                selected_element = page.content()
            # use JS to select the element
            elif locator.startswith("document.") or locator.startswith(
                "[...document."
            ):
                if "prep_actions" in target:
                    try:
                        for prep_action in target["prep_actions"]:
                            page.evaluate(f"() => {prep_action}")
                    except Exception:
                        pass
                try:
                    selected_element = str(page.evaluate(f"() => {locator}"))
                    if not selected_element:
                        selected_element = ""
                except Exception:
                    # the page is wrong, return empty
                    selected_element = ""
            # run program to call API
            elif locator.startswith("func:"):  # a helper function
                func = locator.split("func:")[1]
                func = func.replace("__page__", "page")
                selected_element = eval(func)
            else:
                raise ValueError(f"Unknown locator: {locator}")

            selected_element = html.unescape(selected_element)

            if "exact_match" in target["required_contents"]:
                required_contents = target["required_contents"]["exact_match"]
                cur_score = StringEvaluator.exact_match(
                    ref=required_contents, pred=selected_element
                )
                score *= float(cur_score)
            elif "must_include" in target["required_contents"]:
                required_contents = target["required_contents"]["must_include"]
                assert isinstance(required_contents, list)
                for content in required_contents:
                    content_or = content.split(" |OR| ")
                    cur_score = any(
                        [
                            StringEvaluator.must_include(
                                ref=content,
                                pred=selected_element,
                                tokenize=False,
                            )
                            for content in content_or
                        ]
                    )
                    score *= float(cur_score)
            else:
                raise ValueError(
                    f"Unknown required_contents: {target['required_contents'].keys()}"
                )
        return score


class EvaluatorComb:
    def __init__(self, evaluators) -> None:
        self.evaluators = evaluators

    def __call__(self, last_action, configs, page) -> float:
        score = 1.0
        for evaluator in self.evaluators:
            cur_score = evaluator(last_action, configs, page)
            score *= cur_score
        return score


def evaluator_router(configs) -> EvaluatorComb:
    """Router to get the evaluator class"""
    eval_types = configs["eval"]["eval_types"]
    evaluators = []
    for eval_type in eval_types:
        match eval_type:
            case "string_match":
                evaluators.append(StringEvaluator())
            case "url_match":
                evaluators.append(URLEvaluator())
            case "program_html":
                evaluators.append(HTMLContentEvaluator())
            case _:
                raise ValueError(f"eval_type {eval_type} is not supported")

    return EvaluatorComb(evaluators)


def main() -> None:
    from importlib.metadata import version

    from playwright.sync_api import sync_playwright

    job = json.load(sys.stdin)
    configs = {"intent": job.get("intent", ""), "eval": job["eval"]}
    out = {"score": None, "error": None, "url": None, "playwright": version("playwright")}
    with sync_playwright() as p:
        options = {"headless": True}
        if job.get("executable"):
            options["executable_path"] = job["executable"]
        elif job.get("channel"):
            options["channel"] = job["channel"]
        browser = p.chromium.launch(**options)
        try:
            page = browser.new_context().new_page()
            page.goto(job["final_url"])
            try:
                # run.py: evaluator_router(config_file), then evaluator(trajectory, config_file, page, client)
                evaluator = evaluator_router(configs)
                out["score"] = evaluator({"answer": job.get("answer", "")}, configs, page)
            except Exception as e:  # run.py logs "[Unhandled Error]" and gives the task no score
                out["error"] = repr(e)
            out["url"] = page.url
        finally:
            browser.close()
    sys.stdout.write(json.dumps(out) + "\n")


if __name__ == "__main__":
    main()
