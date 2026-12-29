# Tool profiles: how many tools a client loads

An MCP client loads the description of every tool before its first call, and most send all of them to the model on every turn. Waymark has 40 tools, and an agent that reads and operates pages uses about a dozen. A tool profile is the set of tools a connection lists; what a smaller one leaves out is [found and called on demand](#tools-on-demand), so no profile takes an ability away. (It has nothing to do with browser profiles, the separate cookie jars that a tool's `profile` argument picks.)

| Profile | Tools | For |
|---|---:|---|
| `core` | 14 | Read and operate pages: `act`, `tabs`, `navigate`, `snapshot`, `read`, `grep`, `batch`, `wait`, `screenshot`, `upload`, `download`, `request_human_help`, `await_human_help`; and `discover` for the rest |
| `extended` | 26 | **Recommended for coding agents, and what Waymark writes when it sets up a client.** Also `auth_status`, `cookies`, `challenge`, `evaluate`, `pdf`, `windows`, `tab_groups`, `scripts`, `skills`, `diff`, `whoami`, `name_session` |
| `full` (default of an address without a profile) | 40 | Replaces `skills` with `save_skill`, `list_skills` and `mark_skill_run`. Omits `discover`. Adds `profiles`, `network`, `schedules`, `automations`, `instance`, `capabilities`, `plugins`, `audit`, `history`, `stats`, `traces`, `ui_config`, `report_usage` |

`npm run bench:tokens -- --schemas` measures the schema sizes. The table of tools and the budget of each profile are in `src/mcp/toolProfiles.ts`.

## Choose one

Each connection chooses for itself, in the address or with a header; the header wins:

```bash
claude mcp add --transport http waymark "http://127.0.0.1:9510/mcp?profile=extended"
codex mcp add waymark --url "http://127.0.0.1:9510/mcp?profile=extended"
waymark mcp --profile extended        # the stdio bridge
```

```http
X-Waymark-Tool-Profile: extended
```

Keep the quotes: `?` means something else to zsh. With `?agent=NAME` in the address already, add `&profile=extended`.

**Connect** in the console writes `extended`, and so do the commands and the address it copies. An entry that is there already is not changed. When an entry gets the bridge because tokens are required now, it keeps the profile its address named, or every tool if it named none.

A connection that names none gets `full`. An unknown name also gets `full`, and the server's `instructions` say so.

## Tools on demand

`core` and `extended` have the tool `discover`. Its description names every tool the list leaves out, so an agent knows what it does not see.

| Call | Answer |
|---|---|
| `discover {"query": "login cookies"}` or `{"query": "验证码"}` | Find tools in English or Chinese. The second query asks for a verification code. Each match has a one-line description. `listed` marks tools you can call directly. |
| `discover {}` | Everything the list leaves out |
| `discover {"name": "cookies"}` | Description, what it returns, and the schema of every field |
| `discover {"name": "profiles", "arguments": {"action": "list"}}` | Calls the tool and returns its result. `{}` for no arguments |
| `discover {"name": "cookies", "load": true}` | Also adds the tool to the list of this connection |

A call through `discover` runs what a direct call runs: the rights of the token, the safety checks, the time limit and the ledger entry are those of the tool, under its own name. A tool that a token may not use is found as well, with `noPermission` and the reason, or `allowedActions` where it may use some.

A client that asks you before it uses a tool knows only the name `discover`, so allowing `discover` for good allows what it calls. It therefore calls only what looks at pages or works on them. Everything that needs the `evaluate`, `cookies`, `profiles` or `admin` scope, such as scripts in pages, cookies and the settings of Waymark, has to be loaded first and is then called under its own name, so your client asks you about that tool. `loadFirst` in the answer says which actions these are. The scopes of an [access token](access.md) hold in both cases.

`load` is off unless it is asked for. The tool list stands at the beginning of a prompt, so changing it voids the prompt cache of everything after it, and the tool then costs its size on every turn; a call through `discover` costs neither, and works with clients that ignore `tools/list_changed`. Apart from the tools above it pays only for many calls of the same tool. A connection without a session (`X-Waymark-Stateless`) has no list to add to and says so: it needs `?profile=full` for those tools, and so does a client that ignores `tools/list_changed`.

## How long a reply may be

On a long task the replies fill the context of a model, not the tool list. In `core` and `extended` a reply therefore has a budget of 24,000 characters:

- The most relevant part comes first. In a snapshot that is an open dialog, then what is on screen, then what is new since the last snapshot, then the rest of the page.
- What is missing is said in `leftOut`: how many of how many, and what kind (`"180 link, 20 button in the page"`).
- `rest` in `leftOut` is a handle. `read {"rest": "k3f9a1:120"}` returns the next part of any reply, and `snapshot {"rest": "s17@120"}` the next part of that snapshot, without looking at the page again. A page text goes on with `offset`, as `nextOffset` says. The latest 64 parts are kept, in memory, for the session that asked.
- To find one element in a long page, `grep` it: that costs one short call and gives the ref.
- `replaces` in a snapshot names an earlier one of the same page, whose text need not stay in the context.

| You want | Say |
|---|---|
| Less, or everything, once | `detail: "brief"` (6,000 characters) or `"full"` in `snapshot` and `read` |
| Another budget for the connection | `?budget=60000` in the address or the header `X-Waymark-Budget`; `off` for none |

These profiles also get a shorter form of what is said: JSON without line breaks, and no `refs` in a snapshot, because every line of its `text` begins with the ref. On the six pages of `benchmarks/reply-size` a snapshot costs 11,004 tokens in `core` instead of 49,526, with the same refs. `full` has no budget and keeps the old form, `refs` included, so clients that read that map notice nothing; `?budget=` gives it one.

## Pace

By default Waymark waits out the reaction time of a person before each step, types at a person's speed and pauses between the steps of a batch. For pages where nobody minds a machine, such as your own tools and test sites, a connection can ask for speed:

```bash
claude mcp add --transport http waymark "http://127.0.0.1:9510/mcp?pace=fast"
```

`?pace=fast`, or the header `X-Waymark-Pace: fast`, holds for that connection only. A call's own `speed` or `typing` still counts. On a local test page a three-step form took 1.2 s instead of 7.6 s. Leave it out for sites that judge how a visitor behaves.

## What differs

- The three skill tools `save_skill`, `list_skills` and `mark_skill_run` are one tool, `skills`, with `action` `save`, `list`, `get` or `mark_run`. The old names are in `full` only, `skills` in the two smaller profiles only.
- The smaller profiles describe their tools in fewer words, and explain what tools share once, in `act`: `page`, the query of `find`, `changes`, `deadlineMs`. A step of `batch` takes the fields of `act` and lists only its own.
- A field that can be said in two ways is listed in one: `find` and `offset`, not also `target` and `position`; `find` in `upload` and `download`, not also `selector`, `text` and the others; `wait {ms}`, not also `{for, value}`. Limits on the length of a text are left out. `discover {"name": ...}` shows all of a tool.
- Calls are checked against the full schemas, so everything that is accepted with `full` is accepted here.
- `diff` is deprecated: `snapshot` with `since: "last"` does the same.

A tool that is not listed is called through `discover`, not by its own name. This is about what a client loads and not about what it may do, because any client can ask for `full`; [access tokens](access.md) set limits. The command line and the SDK are not affected.

## Budgets

The answer to `tools/list` may have 15,000 characters for `core` and 24,000 for `extended`; `full` changes only with a tool that changes on purpose. `tests/mcp_tool_budget.test.ts` fails when a list grows past its budget, when a tool has no tier in `TOOL_TIERS`, or when `src/mcp/toolNotes.ts` does not say what it is for, what it returns and how it is searched. A tool that does not fit goes to a tier fewer clients load, where `discover` still finds it.
