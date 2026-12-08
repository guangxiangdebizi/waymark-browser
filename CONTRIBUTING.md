# Contributing to Waymark Browser

[中文](CONTRIBUTING.zh-CN.md) · [Roadmap](ROADMAP.md)

Thanks for helping build Waymark Browser. Issues, discussions and pull requests in English or Chinese are all welcome.

## Three ways in

1. **Use it and tell us where it got stuck.** Run the [local demo](docs/quickstart/README.md#run-the-local-demo) and open a **Trial report** issue, whether you got through or not. The last lines of output are the most useful part.
2. **Write a plugin.** Pointer paths, typing cadence, pacing, idle behaviour, CAPTCHA OCR and the clipboard are capability slots. A plugin is a JavaScript module or a process in any language that computes one result (a path, a delay, a text); Waymark runs it and records which provider did the work. You do not need to know the rest of the browser. Start with [docs/plugins.md](docs/plugins.md) and `examples/plugins/`, and open a **Plugin proposal** if you want feedback first.
3. **Take a roadmap item.** Every item in [ROADMAP.md](ROADMAP.md) says what problem it solves, where the code stands, which files to start from and when it is done. Issues labelled `good first issue` are scoped small.

## Taking an issue

- Comment on the issue to claim it, so two people do not build the same thing. If you stop, say so and it goes back to the pool.
- For anything larger than a bug fix, describe your approach in the issue before writing much code; a draft PR works too.
- One change per pull request. Link the issue it closes.

## From clone to demo to tests (about 10 minutes)

You need Git, Node.js 22+ and Python 3.9+. Every command runs from the repository folder.

**1. Get the code and start the app** (first terminal; the first `npm ci` downloads Electron):

```bash
git clone https://github.com/guangxiangdebizi/waymark-browser
cd waymark-browser
npm ci
npm run app                      # builds, then opens the desktop app; MCP at http://127.0.0.1:9510/mcp
```

**2. Run the demo against it** (second terminal, same folder):

```bash
python -m pip install -e ./cli   # the `waymark` CLI from this checkout (use a venv if your Python asks for one)
waymark demo                     # a scripted agent fills a local mock ticket; you pause it, edit, and find the step
waymark demo --auto              # the same hand-over unattended; prints "demo --auto: OK" when every check passes
```

**3. Run the tests** (second terminal, same folder):

```bash
npm run build && npm test                      # TypeScript build + unit tests
python -m unittest discover -s cli/tests       # CLI tests
npm run test:electron                          # end-to-end against the app from step 1 (port 9510)
npm run test:demo                              # starts its own app on a random port with its own data, then runs waymark demo --auto
npm run test:idle                              # idle behaviour and restore, headless Chrome
```

`npm run test:demo` uses `python3` (`python` on Windows) and finds the CLI in `cli/src` by itself; set `WAYMARK_PYTHON` to use another interpreter. `package.json` lists the other end-to-end tests.

On Linux without a display, run the app with `xvfb-run -a`. Set `WAYMARK_ELECTRON_ARGS="--no-sandbox"` if Electron's sandbox is unavailable.

The headless-Chrome tests use `browser.executablePath: "auto"`, which takes the Chrome named in `WAYMARK_CHROME` and
otherwise looks in the usual install paths (Chrome, Chromium, Edge). Set `WAYMARK_CHROME=/path/to/chrome` where Chrome
lives elsewhere.

## Guidelines

- Follow the [backend architecture and CI rules](docs/architecture.md#1-模块边界) when adding or moving source code.
- Keep low-level work in the browser and out of the model. New features should make agents emit less, not more.
- New behaviour models and solvers belong behind a capability slot (`src/capabilities/`). Read [docs/plugins.md](docs/plugins.md) first.
- Keep secrets where they belong. What an agent receives and what the ledger keeps are different:
  - **Tool results** show the agent the page as it is: `snapshot` gives ordinary fields' values (`filled value="…"`, first 60 characters) and `act` reports changed values, but password, payment-card and one-time-code fields only as `filled (value hidden)`. OCR answers never reach the agent. Cookie values leave Waymark only through the explicit `cookies` export, never in other results (`auth_status` reports state, not values).
  - **The ledger and its snapshot files** never hold field values: fills and typed text are recorded as their length, stored snapshots keep only `filled` / `empty`, and OCR answers and cookies are not written at all.
  - New code keeps both rules, and a test should show it (search the serialized result or ledger line for the value).
- Page-derived data goes back to agents only inside the untrusted-content envelope.
- Add or extend a test with every change. UI changes to the shell should keep `tests/dashboard.test.ts` passing; it forbids inline event handlers, which the shell CSP blocks.

## Pull requests

- Say what changed and why, and how you tested it (commands and what they printed). Screenshots for UI changes.
- Tests: `npm run build && npm test` and the CLI tests always; the end-to-end test closest to what you touched (`package.json` lists them).
- New behaviour gets a test; a bug fix gets a test that failed before the fix.
- Docs and README in the same PR when behaviour changes. The README has an English and a Chinese version; if you write only one, say so and someone will add the other.
- Small, readable commits in English. No generated files (`dist/`, `node_modules/`) and no personal settings.

## Releasing

Bump `cli/src/waymark_browser/__init__.py` and `package.json`, add a section to `CHANGELOG.md`, then push a `vX.Y.Z` tag. The release workflow publishes the CLI to PyPI through Trusted Publishing and creates the GitHub release.
