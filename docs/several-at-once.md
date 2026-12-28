# Several accounts, schedules or tabs at once

*[简体中文](several-at-once.zh-CN.md)*

The lists of the console act on one thing or on many. Beside a mouse every row has a box; Shift takes a range. On a phone, press **Select**, then the rows. What you chose stays chosen while you search for more, and the bar says how many of them are not in sight.

| List | Acts |
|---|---|
| Schedules | Pause, resume, run when there is room, move to the trash; restore in the trash |
| Accounts | Put into a group, another exit, export, move to the trash; restore in the trash |
| Tabs | Close, suspend |

Tasks and proxy nodes have none: stopping a task is a decision about that task, and a node has nothing to undo.

- **Each is judged when its turn comes.** The server looks at every item at that moment, does the act or keeps it with a reason: an agent is at work in the account, a page has unsent input, a schedule is running. What it kept is named, and **Try these again** takes only those.
- **It is finished without you.** Close the page right after pressing: the work goes on, and the result is there when you come back, until you dismiss it. It is kept in memory, so a restart of Waymark ends it: the item at hand is finished, the rest is left as it was.
- **It can be taken back** where one item could be: pausing, resuming, closing, a group, the trash. Undo touches only what the act changed.
- **The ledger has every item once**, as yours: `schedule.pause`, `profile.trash`, `tabs.close` and so on.
- Before accounts go to the trash, the console shows which of them are in use and stay, and which schedules use the others and would fail.
- **Run when there is room** puts schedules in line. They start one after another within the limits that hold for runs on time: two pages, `ecosystem.modulesAtOnce` modules, one at a time on a site. The line is in memory too. **Stop** takes a schedule out of it.
- Another exit is any free node or any of a region. One node by name serves one account.

## HTTP

Needs the `admin` scope.

```text
POST /api/bulk              {"kind": "schedules", "act": "pause", "items": [{"id": "…", "name": "…"}], "options": {}}
GET  /api/bulk              the job of each kind: at work, or done and not dismissed
POST /api/bulk/ID/undo
POST /api/bulk/ID/dismiss
```

`kind` is `schedules` (`pause`, `resume`, `run`, `trash`, `restore`), `accounts` (`group` with `{"group": "…"}`, `exit` with `{"node": "auto"}`, `"region:JP"` or `"direct"`, `trash`, `restore`) or `tabs` (`close`, with `{"anyway": true}` also where something would be lost, and `suspend`). With `"look": true` nothing is done: the answer says what would be kept, and why. The first call answers before the work is done. A second act on the same kind is refused with 409 until the first has ended.
