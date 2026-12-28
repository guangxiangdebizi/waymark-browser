# Scripts from repeated work

[简体中文](scripts.zh-CN.md)

An agent that has done a task two or three times does not have to read the pages again for the next one. Waymark makes a script out of the runs in its ledger: what was the same stays, what differed becomes a named input, and what only one run did is left out. The script runs in one call and returns a few words.

```text
scripts {"action": "synthesize", "name": "refund"}
scripts {"action": "run", "name": "refund", "inputs": {"orders": "1004", "full_name": "Dora Ek", "amount": 41.5}}
```

```bash
waymark scripts --synthesize --save refund
waymark scripts --run refund --input orders=1004 --input full_name="Dora Ek" --input amount=41.5
```

## Which runs it is made from

- Without `session`: your own last work, and every session of the last 30 days that ended the same kind of work in the same way (the same control, on an address of the same form) in the same profile. Other agents may be at work in the same Waymark; what they did last is never taken for yours. If you have done nothing yet, the answer says so and names the sessions there are.
- With `session`: the sessions you name, one or a list. `whoami` shows your own.
- Your own are the calls of your connection. Calls that belong together and come over several connections are one session when they carry the same job (`?job=` in the MCP address, `--job` on the command line) or, on the command line, the same `--session`.
- Where the runs are not only your own work, `others` says whose they are. Where tasks are kept apart (`forbidCrossTask`), only your own work is used.
- A session that did the task several times in a row counts as several runs. Each begins where the same kind of address was opened.

From a single run Waymark can only copy the steps, and what was special about that run stays in them. The answer says so. With two or more it compares: steps are matched by what was done to what (kind of action, role and name of the control, form of the address), not by their place. The latest 12 runs are compared, or as many as you name sessions. A script holds as many steps as the task has; of a single run the last 24 are copied, and the answer says how many came before them.

| In the runs | In the script |
|---|---|
| The same in all: a button, a choice in a list, a ticked box | Stays as it is |
| A different order number in the address or in a link | An input; one input if it varies in the same way in both |
| Text typed into a field | An input named after the field. The ledger has no typed text, so there is nothing else it could be |
| A field that only some runs filled | An input with `required: false`; its step is left out when you give no value |
| Fields filled in another order, a field filled twice | One step for each field |
| Another page visited, a step in only some runs | Left out, and listed under `dropped` |

Elements are found by role and exact name, whichever way the runs named them: by ref, by role and name, by text or in `find`. A selector, and which of several is meant (`nth`), stay as they were asked for. An element without a name, a file upload and a drag between two elements cannot be repeated on another page; `dropped` says so.

The ledger of 0.36 and older did not keep targets named by role and name. Runs with such steps are not used, because the script would leave out what they did; if there are no others, `synthesize` refuses and saves nothing.

## When it is trusted

| `state` | Meaning | What `run` does |
|---|---|---|
| `draft` | New or changed. No run has shown that it reaches its end state | Its first run is its proof: on a new tab, with the values you give, **for real** |
| `validated` | The last run reached the end state | Runs, in the tab you name or your current one |
| `suspect` | The last run left its way | Refuses, and sends nothing, until `validate` has passed |
| `unknown` | Saved before Waymark kept states | Runs as it always did |

The **end state** is what was true at the end of every run and not before its last step: a heading or control that appeared, a text that a `wait` found, an address it led to. If the runs show nothing of the kind, the answer says so, and you pass it: `expect {"text": "Refund sent"}` with `synthesize` or `save`. A script without an end state runs, but it can never be validated, and it is not held back when it fails.

A run also checks the address after each step that led somewhere in all runs. A sign-in page in place of the form stops the script before it types anything.

## When the page has changed

The run stops at the step that does not fit. The answer has

- `divergedAt`: the step, what it was to do, why it failed, and `sent`: whether anything of it reached the page (`none`, `all`, `unknown`),
- `remaining`: the steps left, with `{{name}}` where a value goes,
- `next`: what to do now, and on which page.

Do the rest yourself, then save the corrected steps (`save` keeps the inputs and the end state) or synthesize again from newer sessions. `validate` runs the script for real on a new tab and clears it. If every step was carried out and only the end state is missing, look before you repeat anything: the work may have been done.

A pause, a person taking over, a refused confirmation, a challenge, a lost connection or the end of the time budget stop a run too. They say nothing about the script, and its state stays.

## By hand

`save {name, steps, expect}` takes the steps of [`batch`](../README.md#mcp-tools). `{{order}}` in any text of a step makes an input `order`. In an address the value is encoded.

## What is stored

`declarative-scripts.json` in the audit folder ([local data](local-data.md)): steps, inputs (`name`, `kind`, `required`, `label`), end state, state, the names of the source sessions, the last five validations, the last success and failure, and the screen it last worked on. A value you give is not stored, neither there nor in the ledger, except where a run shows it to everyone anyway: an address that was opened and the name of a control that was clicked are in the ledger as for any other step. If all the source runs were given the same value and the page repeats it in its last heading, that heading can become the end state; pass `expect` to choose another.

Each run also writes a `script.run` entry to the ledger: the script, how it ended, the step it stopped at and how many steps were handed back.

Schedules run a script only if it does nothing but read, and none that needs inputs.
