# People and agents on the same pages

Who may change a page, and when a call has to look again before it does.

## When you take control

Pausing, taking over a tab or a task, and the emergency stop end what is running at once. They also end every call that had begun and was waiting at that moment: in a `wait`, in a pause between two steps, for its turn, or for a check. Resuming does not bring these calls back, because you may have edited the page they were planned for.

| Code | Meaning | What the agent does |
|---|---|---|
| `PAUSED`, `HUMAN_TAKEOVER` | You hold the browser, the tab or the task now | Wait until you give it back |
| `USER_ABORTED` | An action was running when you took control | Take a snapshot; part of it may have been sent |
| `CONTROL_CHANGED` | The call began before you took control. Nothing more was sent after that | Take a fresh snapshot and decide again; a new call works normally |

Live control also protects a tab that belongs to no task. If you take over the tab in the console while a live viewer holds it, disconnecting that viewer leaves your takeover in place.

`CONTROL_CHANGED` carries `by` (`pause`, `tab_takeover`, `task_takeover`, `emergency_stop`) and `at`. The ledger records it as `control.changed`, and the entry of a batch that ended this way has `stoppedBy`. A takeover of one tab or task does not concern the others; a pause and an emergency stop concern all.

The steps of a batch count as one call. So do the steps of a declarative workflow and of a schedule's recipe. A workflow or schedule written as a module makes its own calls, and each of them counts from its own beginning.

## When an act needs your yes

The safety mode decides what an agent may do without you. Set it in **Settings → Asking me → When the AI does something risky**, or as `safety.mode` in the settings file.

| Mode | What happens |
|---|---|
| `guard` (default) | Only what is clearly dangerous is refused. Nothing asks you |
| `review-writes` | The agent reads, clicks about and fills in freely. It stops before what sends, publishes, pays, deletes, grants, signs out or hands over a secret, and on a page where the site pushes back |
| `review` | It stops at every sign of risk, odd labels and covered buttons included |
| `dry-run` | Clicks and typing are judged and not carried out |

For work without anybody at the screen that publishes something, use `review-writes`.

A question shows what would be done, on which site, for which task, and the text that would go. You can answer it in any of these places, and no desktop window is needed:

- the Waymark window, in the pill next to the page;
- the console, on every one of its pages, also on a phone that reaches it ([access.md](access.md));
- the command line: `waymark confirm` lists the questions, `waymark confirm allow ID`, `waymark confirm allow ID --text "better wording"`, `waymark confirm deny ID`, `waymark confirm deny ID --takeover`;
- over HTTP: `GET /api/safety/pending`, then `POST /api/safety/pending/ID/decide` with `{"decision": "allow" | "deny" | "deny-takeover", "editedValue": "..."}` and the header `x-waymark-local-settings`.

The first answer counts and closes the question everywhere; a later one gets status 409 with what was decided. No answer within `safety.confirmTimeoutMs` (90 seconds; up to 300) is a no. Pausing or taking over the tab ends the question too.

After a yes Waymark looks again. If the button became another one, or the text changed while you were reading, nothing is sent and the agent gets `TARGET_DRIFT`. If you changed the text, your wording is what goes, and the result tells the agent so (`editedByUser`).

| Code | Meaning |
|---|---|
| `CONFIRM_DENIED` | You said no. Nothing was sent |
| `CONFIRM_TIMEOUT` | Nobody answered in time. Nothing was sent |
| `HUMAN_TAKEOVER` | You said no and took the tab over |

### Who may answer

A person. There is no MCP tool and no argument that approves an act; `confirmed: true` is refused. Agents cannot open the console or act on it, a page cannot reach the API from another origin, and `waymark confirm allow` refuses in a shell that carries an agent's marker. An agent that may run any program on your computer can still imitate a person's request. Where that matters, require access tokens and give the agent one without the `admin` role ([access.md](access.md)).

### What it cannot see

The mode judges what a control is: a form that posts, a payment field, a password, the confirm button of a dialog, a label such as "Publish" or "Delete", what lies on top of the point that is clicked. A script behind a button called "Continue reading" that sends something shows none of these signs, and neither does a list that saves as soon as its value changes. On the other side, it asks for some harmless acts: a button in a dialog, such as a cookie notice, and labels with a word like "remove" or "post". `tests/hostile_pages.test.ts` holds both lists.

## When tasks share an account

Draft checks include child frames. If a document does not answer, the agent gets a warning to check open drafts before saving. Other frames still report their unsaved input.

Tabs are separate; the account behind them is not. Two tasks with the same profile on the same site share its drafts, its basket and its session. Waymark looks after what it can see by itself, and a task can name the rest.

| What happens | What Waymark does |
|---|---|
| Two tasks edit one draft | While one has input that is not saved, the other cannot write into or save the same form. After it was saved, the other has to load the page again before it saves |
| Two tasks submit the same thing | The first goes through. The second is told, and has to look again |
| One task changes what another has read, such as a basket before it is paid | The next act of the other that sends, pays or deletes is stopped, with what changed and by whom |
| One task signs out while another works | The sign-out is refused until the other has ended |

Reading is never stopped. Tasks on different things do not wait for each other: two drafts, two new posts written on the same page, two entries of one list.

| Code | Meaning | What the agent does |
|---|---|---|
| `CLAIMED_BY_OTHER_TASK` | Another task, or you, hold this now. Nothing was sent | Go on with something else, and try again later |
| `CHANGED_BY_OTHER_TASK` | Another task changed this after the page was loaded. Nothing was sent | With `reload: true`, load the page again, look and decide. Otherwise check whether it matters; the same call then goes through |

A call that reads gets the same news as a `warning`, once for each change. The ledger notes a stop as `tasks.conflict`.

### Claims by name

Where the address does not say what a page is about, or several pages belong together, a task names it: `tabs` with `action: "claim"`, `object: "basket"` and `covers: ["/basket*", "/checkout"]` (without `covers`, the page the tab shows). Other tasks can read those pages and change nothing on them. `action: "release"` ends the claim, and `tabs` lists the claims on the sites a task works on. On the command line: `waymark claims add basket --covers "/basket*" --covers /checkout`, `waymark claims release basket`.

Everything a task holds is free when the task ends, and ten minutes after its last call, crashed or not.

### You come first

Your own clicks and typing never wait for a claim. **Home** in the console and `waymark claims` show what tasks hold. **Take over** (`waymark claims take ID`) makes it yours for an hour or until you let go (`waymark claims free ID`); for input that is not saved it takes over the tab.

### One job, many connections

A script that opens a new connection for every call looks like a new task each time. Give the job a name, and all its calls are one task with one set of tabs and claims: `?job=nightly-report` in the MCP address, the header `X-Waymark-Job`, `waymark --job nightly-report ...` or `WAYMARK_JOB`. The task ends when no call has come for the idle time. Without a name each call leaves its page behind, unless it opens it with [`temporary`](memory.md#what-is-left-and-tidying-it-up).

### Several programs with one name

Two terminals with the same `WAYMARK_SESSION`, or a script next to the agent that started it, are one task. A command without a page means the tab that this program used last. A program that has not used one yet takes the last one of the session, unless another program of the session is still running: then it is asked which tab it means. The sub-agents of one AI tool cannot be told apart by anything they send, so an answer about the current tab names it (`[tab 18: Title  https://…]` on stderr), and agents that work side by side give `--session`.

### Using the tab of another task

Reading and writing stay allowed unless you turn on **AIs may only use their own tabs**. A script without a job name depends on it, since each of its calls is another task, and refusing would break it. What did harm, a write into or over the unsaved work of another task from a second tab, is stopped now without that setting. A task that writes into another task's own tab still gets a warning.

Closing is another matter: a closed page does not come back, and a terminal in a page may work for an hour while its agent waits. An agent cannot close a tab that another task still needs (`TAB_OWNED_BY_OTHER_TASK`, nothing was closed). A task needs its tabs while it is at work, and also after it went quiet:

| Who began the task | Its tabs stay its own |
|---|---|
| An agent with an open MCP session, or a program with a leased browser | As long as that is open |
| A job, or an agent on the command line, that comes back under its name | Until a day after its last call |
| A terminal or a script that runs `waymark` commands without a name | While that program runs. After it has ended, anybody may close them |
| Another caller without a name, over HTTP | While another caller could tell it apart; two such scripts can close each other's tabs, as before |

When the task has ended or its session is over, anybody may close what it left. The same holds for closing by a filter: `{"filter": {"idleMinutes": 30}}` takes your own tabs and those left over, never a person's, and names the others under `kept`. `reuseTab` does not take up the tab of a session that is still open, `browser.hygiene.maxTabsPerProfile` makes room only with tabs of ended or quiet tasks nobody waits for, and an agent cannot park an account or change its exit under the page of another that may come back. A person is asked nothing of this: in the console every tab can be closed.

### What it cannot see

- Input that another program or another computer changes.
- Page scripts of an agent (`evaluate`), schedules and declarative workflows. They are not checked, though a person can still stop them.
- That a button without a form and a harmless name empties a basket, until it is pressed. The request it sends is seen then, and other tasks are told.
- With engine shards on, claims by name and the list of what is held are not available.
