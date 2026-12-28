# Playwright and other DevTools programs in a signed-in profile

A script that already exists (Playwright, Puppeteer, browser-use, Stagehand, agent-browser) can drive a Waymark profile over the Chrome DevTools Protocol. It gets a **lease**: an address of its own for a while, held to the same rules as an agent. The person sees it as a task, takes a tab from it whenever they want, and ends it there.

## From Python

```python
from playwright.sync_api import sync_playwright
from waymark_browser import WaymarkClient

with WaymarkClient(agent="report") as client:
    with client.cdp_lease(profile="work", task="Export invoices") as cdp_url, sync_playwright() as p:
        context = p.chromium.connect_over_cdp(cdp_url, is_local=True).contexts[0]
        page = context.new_page()
        page.goto("https://billing.example/invoices")
        page.click("text=Export")
```

`ttl` is the lease's length in seconds (3600 when left out, 28800 at most). The lease ends with the block, also when the block fails.

- The profile's tabs, cookies and sign-ins are in `browser.contexts[0]`. A new context would be a browser without them, so `new_context()` is refused.
- `is_local=True` lets `set_input_files` name files by their path.

## From Node.js

Install Waymark with pip or pipx and run `waymark setup` and `waymark start`.
Use the [client in this repository](../npm/sdk/index.mjs). Run `npm ci` in the repository root
for Playwright and save the example there as an `.mjs` file. Replace `work` and the example URL
with your profile and page.

```js
import { chromium } from 'playwright-core';
import { WaymarkClient } from './npm/sdk/index.mjs';

const client = new WaymarkClient({ agent: 'report' });
const lease = await client.cdpLease('work', { task: 'Export invoices' });
try {
  const [context] = (await chromium.connectOverCDP(lease.cdpUrl, { isLocal: true })).contexts();
  await (await context.newPage()).goto('https://billing.example/invoices');
} finally { await lease.end(); }
```

On Node.js 24 or newer, with `await using lease = …` the lease ends with the block. Puppeteer takes `lease.webSocketDebuggerUrl`, Stagehand `lease.cdpUrl` as `localBrowserLaunchOptions.cdpUrl`.

## From any other program

```bash
curl -X POST http://127.0.0.1:9510/api/profiles/work/cdp-lease \
  -H 'X-Waymark-Local-Settings: 1' -H 'Content-Type: application/json' -d '{"ttlSeconds": 600, "task": "Export invoices"}'
```

The answer has `id`, `cdpUrl` (for clients that take an HTTP address, like Playwright), `webSocketDebuggerUrl` (Puppeteer's `browserWSEndpoint`), `taskId` and `until`. `DELETE /api/cdp-lease/<id>` with the same headers and `{}` ends it. Both routes answer programs on this computer only; with [access tokens](access.md) they take the `evaluate` scope and the profile.

## What holds during a lease

| | |
|---|---|
| A person takes a tab (help request, takeover) | Every step in that tab fails with `HUMAN_TAKEOVER` until they give it back. The program hears nothing of what the page shows or sends meanwhile, and requests it wanted to stop go through. Its other tabs go on. |
| Addresses | `file:`, `chrome:`, `view-source:` and the others Waymark never opens fail with `ACTION_DENIED`. |
| Uploads | Only files in `uploads.allowedRoots`, never keys or Waymark's own data (`UPLOAD_PATH_DENIED`). A file sent as data is refused, because nobody can tell where it came from. |
| Identity | The User-Agent, screen, media features, time zone, languages and position stay the profile's. A script that wants others gets `ACTION_DENIED`; set them in the [profile](profiles.md). |
| Cookies | A token needs the `cookies` scope to read or change them through DevTools. |
| Other tasks' tabs | As for agents: a warning in the ledger, or a refusal with `taskSettings.forbidCrossTask`. Closing a tab that another task still needs is always refused ([why](shared-control.md#using-the-tab-of-another-task)). |
| Downloads | Files go to Waymark's folder ([downloads](downloads.md)); the program gets no download events. |

The ledger has `cdp.external.navigate`, `.input`, `.script`, `.upload`, `.cookies`, `.command` and, at both ends, `.lease` and `.end`. Steps that follow one another within a second are one entry with counts (`mouse`, `keyboard`, `characters`, `scripts`). It holds no typed text, no keys, no positions, no scripts, no file names, and addresses without their query.

Input that comes over DevTools is the program's own: Waymark adds no human pointer paths or typing rhythm to it. Use Waymark's own tools where that matters.

## When it ends

One program at a time per profile, and one connection per lease. The lease ends, and its port closes, when

- the program gives it back, or the person stops the task,
- its time is over,
- nobody connects within a minute, or the connection is gone for half a minute,
- the profile's browser closes, or Waymark restarts. An update that keeps the browser open ends the lease and keeps the tabs.

Tabs the program opened belong to its task and are tidied with it (`taskSettings.tidyOnFinish`).

## What cannot be leased

- Profiles on the Waymark window's own engine, where DevTools would reach the window itself, on Firefox or Camoufox, or in engine shards. Set `engine` to `chrome`, `edge` or `chromium`.
- Any profile while safety mode is `review` or `dry-run`, which look at each step before it is taken, or while `browser.allowPageScripts` is off, since whoever has DevTools runs scripts.
