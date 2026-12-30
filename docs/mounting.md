# Mounting a script: from a file to an automation in one step

A script that lies somewhere on the computer becomes an automation: it gets a form for what it wants to be told, a button
that runs it, times at which it runs by itself, a record of every run with its log, tables and files, and a sentence that
says what came of it. The script does not have to know anything about Waymark.

Python, JavaScript, PowerShell, shell and batch files work, and programs (`.exe`). They run on this computer as if you had
started them yourself, with your rights.

## Three ways to add one

**On the page.** Automations → *Add script…*, or drop the file on the page. The box takes the full path of the file, the
whole command with which you start it today, a line of a crontab, or the text of the script. Waymark reads it and shows a
form; the script is not run for that. A file you drop is read in what it was written in and kept as UTF-8, in the form its
interpreter expects. *Save and try* runs it at once and shows what it says.

**On the command line.**

```console
$ waymark recipes add D:\kit\stock.py --run
$ waymark recipes add "python D:\kit\run.py trends --day 3" --when "every day 08:30"
$ waymark recipes add stock.py --check          # only says what was read in it
```

**By asking an AI.** An agent uses the MCP tool `automations`: `check` reads a script, `add` proposes it. You allow it once,
in the console; until then nothing runs. A script an agent brought by its path runs only as it was when you allowed it.
If the file changes, its runs stop with the reason until you have looked at it again. An agent names files of this
computer: a script on a network share is added by you, because to look at an address somebody else has chosen would send
that computer your Windows sign-in.

## What is recognised

| In | What is read |
|---|---|
| Python | `argparse`, `click` and `typer` options with their types, choices, defaults and help; `sys.argv[1]` and so on; the docstring; packages this Python lacks |
| PowerShell | the `param()` block, `ValidateSet`, `Mandatory`, and the comment-based help |
| JavaScript | `parseArgs` of Node, `commander`, `yargs`, `process.argv[2]` |
| Shell and batch files | how many arguments they use (`$1`, `%2`) |

Python and PowerShell parse their own scripts, and nothing in them is executed. The words of a command line you paste fill
in the first answers of the form.

You also learn what would go wrong once nobody sits in front of it: a package that is missing, with the command that
installs it; a script that waits for somebody to type; one that repeats itself for ever, which a schedule does better; a
mistake in its text. If the usual Python lacks a package and another one on the computer has them all, that one is used,
and the form says so.

### Which Python

The one of the project (`.venv`, `venv` or `env` beside the script or up to three folders above it, within its repository);
for a script with [inline metadata](https://peps.python.org/pep-0723/) `uv`, where it is installed; otherwise the first
`python` on the search path. The form can name another one. When packages are missing, Waymark asks the Pythons that are on
the search path, noted by their installer in the registry, in your own folders or in `Program Files`. One that merely lies
in `C:\` is not started, because every account of the computer can put a folder there.

### Saying it in the script

Comments near the top of the file go before what was recognised:

```python
# waymark name: Stock of the shops
# waymark about: Looks at three shops and tells of what runs low.
# waymark input shop (url, required): Address of the shop
# waymark input days (number, --days) = 7: How far to look back
# waymark input mode (fast|slow) = fast
# waymark when: every day 08:30
# waymark limit: 20 minutes
```

`//`, `REM`, `::` and `--` work as well as `#`. An input with a flag, such as `--days`, is passed as an argument. One without
is read from the environment, here `WAYMARK_INPUT_SHOP`. Types: `text`, `number`, `integer`, `yes/no`, `list`, `url`, `file`,
`secret`, `multiline`, or choices with `|` between them.

## What a script is told

| Variable | What it holds |
|---|---|
| `WAYMARK_INPUT_<NAME>` | one input; a list has a line for each value |
| `WAYMARK_INPUTS` | a JSON file with all of them, except passwords |
| `WAYMARK_FOLDER` | a folder for this run: files left there stay with the run and are offered for download |
| `WAYMARK_BEFORE` | a JSON file with the result of the run before it, when another automation set this one off |
| `WAYMARK_URL`, `WAYMARK_TOKEN` | how to reach this Waymark. The `waymark` command and its Python client read them by themselves, so a script can open pages, read them and act without any settings. The token exists only where access asks for one, and ends with the run |
| `WAYMARK_PROFILE`, `WAYMARK_JOB` | the account of the run, and its id |

Text is UTF-8 in both directions. Nobody can type anything: a script that asks ends with an error that says so.

A script you added by its path starts in its own folder. One whose text is kept in Waymark starts in the folder of the
run, so whatever it writes there stays with the run.

## What a script can say

Nothing at all is fine: exit code 0 is a success, and the last line it printed is the conclusion. It can say more with lines
of JSON on its standard output:

```python
print(json.dumps({"progress": [3, 10], "now": "third shop"}))            # while it works
print(json.dumps({"summary": "3 items run low", "rows": [...]}))         # as its last line
```

| Field of the result | Meaning |
|---|---|
| `summary` | the conclusion in one sentence |
| `rows` | a table: a list of objects |
| `blocks` | tables, texts, figures, links and files with titles, as [workflow modules](scheduled-workflows.md) return them |
| `found` | what somebody should be told of: a list of texts, or of `{text, value, url}` |
| `ok: false`, `error` | the program ended, and its work did not succeed |
| `next` | nothing new can be there before this time |
| `more` | it stopped with work left |
| `done` | the work is finished for good, so its schedule turns itself off |

A program that prints one JSON text over several lines is understood too. Everything else it prints is its log, with the
time of each line.

## Running it by itself

*Let it run by itself…* on its card, `waymark recipes schedule`, or `automations {"action": "schedule"}`. Schedules, their
history and exports are those of every other automation ([recipes.md](recipes.md)). Its name opens its own page, with its
schedules, its last result and all its runs.

- A run ends after 60 minutes unless you say otherwise. It is then recorded as not finished, with what it had said by then.
- Two schedules of the same script never run at the same time. As many scripts run side by side as `ecosystem.modulesAtOnce` says.
- When you stop a run, everything the script has started ends with it. It also ends when Waymark does.
- A script that publishes, deletes or pays can be marked so under *More settings*. Each run or schedule then needs your
  permission, as with [every recipe](recipes.md#effects-and-grants). Unless you say that a schedule may go on with whatever
  is put in, it does not start the script once an agent has changed its inputs or its file has changed, and
  [asks you first](recipes.md#what-a-grant-for-a-schedule-covers).

## Changing and removing it

A script added by its path is followed: change the file, and the next run is the new one. Each run keeps the SHA-256 of the
file it ran, so that a change can be seen later. The text of a pasted script is changed in the form. Schedules go on with the
changed automation; only when it goes further than before (say, from a draft to publishing) do they ask again.

Added once more with the same words, a script is the same automation: what you add takes its place, and the answer says so.
Another command of the script (`card.py trends`, `card.py asin`) or other words behind it (`post`, `post --publish`) make an
automation of their own, with its own form, times and history. `--id mine.card-trends` says which one is to be changed.

*Remove* takes the automation and its schedules away and offers to undo that. A script file of yours is never deleted. The text
of a pasted one is kept for 30 days in `recipes/removed`.

## In a recipe

A program is a step like any other, `{"kind": "program", "run": "job.py", "with": "python", "args": ["--fast", {"input": "day",
"flag": "--day"}]}`. It is the only step of its phase, and its phase is at least `draft`, because nobody can tell what a program
does. A phase after it finds its result in `WAYMARK_BEFORE`, so a recipe can fetch, clean and send in three phases, or read a
page first and hand the rows to a script. A package from somebody else runs only the files it brings along, and only after you
have trusted their hash ([plaza.md](plaza.md)).

## Limits worth knowing

- A password you give a schedule belongs to that automation and that field. A schedule of another one that names it is
  refused, and in a field that is no password its reference is only text.
- What a schedule before it hands on (`{{before.summary}}`) may be words of a page. If such a value begins like an option
  (`--out`) and its input has no `--flag` to be tied to, the run ends before it starts and says so.
- Passwords are kept out of the log, the result and the record, but a script that wants one as an argument has it on its
  command line, where other programs of the same user can read it. Reading it from `WAYMARK_INPUT_…` avoids that.
- A batch file cannot be given the characters `& | < > ^ % ! "` as arguments, since Windows would run what follows them. Such a
  run is refused; the script can read the value from its environment.
- A script that is started when files arrive gets up to a thousand of them, and as many as a command line holds where its form
  passes them as arguments: some three hundred on Windows, and some sixty for a batch file. The next run gets the others.
- The log keeps the first 64 MB of what a script says.
