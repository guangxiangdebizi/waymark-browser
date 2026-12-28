# Waymark for Node.js

**`waymark-browser` is not published on the npm registry.** Install the browser from [PyPI](https://pypi.org/project/waymark-browser/) and use the JavaScript SDK directly from this checkout. The SDK needs Node.js 22 or later and has no external dependencies.

## Start Waymark

The desktop app also needs Python 3.9+ and Node.js **22.13+** with npm. In a Python virtual environment, run

```bash
python -m pip install waymark-browser
waymark setup
waymark start
```

For later sessions, run only `waymark start`. The SDK connects to the running app.

## Use it from a program

Download or clone [the repository](https://github.com/guangxiangdebizi/waymark-browser). Save this as `read-page.mjs` in the repository root, next to the `npm` directory.

```js
import { WaymarkClient } from './npm/sdk/index.mjs';

const wm = new WaymarkClient({ agent: 'reader', session: 'example' });
try {
  const tab = await wm.open('https://example.com');
  try {
    const page = await wm.read({ page: tab.id, grep: 'Example' });
    console.log(page.outcome === 'content' ? page.text : page.outcome);
  } finally {
    await wm.closeTab(tab.id);
  }
} finally {
  await wm.close();
}
```

Run `node read-page.mjs`. The script opens a tab, prints matching lines or the reason it couldn't read the page, and closes its own tab. Closing the client alone leaves the task and its tabs in Waymark.

For CommonJS, use this line in a `.cjs` file and put the calls inside an async function.

```js
const { WaymarkClient } = require('./npm/sdk/index.cjs');
```

Both entry points have TypeScript declarations. Keep `npm/package.json` alongside `npm/sdk/` because the client reads the version from it. If you move the script, adjust the import relative to the script.

## Work with a running browser

- The default address is `http://127.0.0.1:9510`. Set `WAYMARK_URL` or pass `url` to the constructor for a different instance. To continue a CLI task, use the same address, agent and session.
- Use `wm.snapshot({ page: tab.id })` to find controls, `wm.act(...)` to interact with one, or `wm.batch(...)` to group steps. Use `wm.tools()` to list tools and `wm.call(name, args)` to call any of them.
- For Playwright or Puppeteer, use `const lease = await wm.cdpLease('work')` with a Chrome, Edge or Chromium profile named `work`. Keep `lease.cdpUrl` private. Call `await lease.end()` in a `finally` block. See [external programs](../docs/external-programs.md).

Errors have a `code`, a `hint` and `data`. A `StaleRefError` means you need a fresh snapshot. On `PausedError`, wait for the person to return control. On `UncertainError`, check the page before trying again. The action may already have happened.
