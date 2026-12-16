import argparse


TOOLS = {
    "grep": "grep", "upload": "upload", "diff": "diff", "tab-groups": "tab_groups",
    "save-skill": "save_skill", "list-skills": "list_skills", "mark-skill-run": "mark_skill_run",
    "pdf": "pdf", "windows": "windows", "history": "history",
}


def add_commands(sub, page_arg, check_ref):
    def tab_command(name, help_text):
        parser = sub.add_parser(name, help=help_text)
        parser.add_argument("--page", type=page_arg)
        return parser

    p = tab_command("grep", "search visible text or snapshot lines")
    p.add_argument("pattern")
    p.add_argument("--over", choices=["ax", "content"])
    p.add_argument("--regex", action="store_true", default=None)
    p.add_argument("--case-sensitive", action="store_true", default=None)
    p.add_argument("--context", type=int)
    p.add_argument("--limit", type=int)
    p = tab_command("upload", "select local files from the server, or clear with no files")
    p.add_argument("files", nargs="*")
    p.add_argument("--ref", type=check_ref)
    p.add_argument("--selector")
    p.add_argument("--text")
    p.add_argument("--role")
    p.add_argument("--name")
    p.add_argument("--nth", type=int)
    p.add_argument("--frame", type=int)
    p.add_argument("--exact", action="store_true", default=None)
    tab_command("diff", "compare this tab against its last snapshot")
    p = tab_command("tab-groups", "list or change task groups")
    p.add_argument("action", nargs="?", choices=["list", "update", "move", "remove"], default="list")
    p.add_argument("--group-id")
    p.add_argument("--name")
    p.add_argument("--color")
    p.add_argument("--collapsed", action=argparse.BooleanOptionalAction)
    p = sub.add_parser("save-skill", help="save a reusable skill from the current task")
    p.add_argument("name")
    p.add_argument("description")
    p.add_argument("--goal")
    p.add_argument("--step", action="append", dest="steps")
    p.add_argument("--note", action="append", dest="notes")
    sub.add_parser("list-skills", help="list skills or read one by name").add_argument("name", nargs="?")
    sub.add_parser("mark-skill-run", help="record use of a skill").add_argument("name")
    p = tab_command("pdf", "save the tab as a PDF in the server downloads directory")
    p.add_argument("--landscape", action="store_true", default=None)
    p.add_argument("--print-background", action=argparse.BooleanOptionalAction)
    p.add_argument("--page-size", choices=["A4", "Letter"])
    p = sub.add_parser("windows", help="list, create or close desktop browser windows")
    p.add_argument("action", nargs="?", choices=["list", "create", "new", "close"], default="list")
    p.add_argument("--window-id", type=int)
    p.add_argument("--site", dest="site_url", help="address for the new window")
    p.add_argument("--allow-local-file", action="store_true", default=None, help="allow a trusted file:/// HTML preview")
    p.add_argument("--profile")
    p = sub.add_parser("history", help="search recorded browsing history (your task by default)")
    p.add_argument("query", nargs="?")
    p.add_argument("--since", help="inclusive ISO 8601 date-time with timezone")
    p.add_argument("--until", help="inclusive ISO 8601 date-time with timezone")
    p.add_argument("--scope", choices=["mine", "all"])
    p.add_argument("--limit", type=int)


_FIELDS = {
    "grep": "page pattern over regex case_sensitive context limit",
    "upload": "page ref files selector text role name nth frame exact",
    "diff": "page",
    "tab-groups": "action page group_id name color collapsed",
    "save-skill": "name description goal steps notes",
    "list-skills": "name",
    "mark-skill-run": "name",
    "pdf": "page landscape print_background page_size",
    "windows": "action window_id site_url profile allow_local_file",
    "history": "query since until limit scope",
}
_MCP_FIELDS = {
    "case_sensitive": "caseSensitive", "group_id": "groupId", "print_background": "printBackground",
    "page_size": "pageSize", "window_id": "windowId", "site_url": "url",
    "allow_local_file": "allowLocalFile",
}


def request(command, args):
    return TOOLS[command], {
        _MCP_FIELDS.get(key, key): value
        for key in _FIELDS[command].split()
        if (value := getattr(args, key, None)) is not None
    }
