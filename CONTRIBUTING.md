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

## Setup

```bash
npm ci
npm run build && npm test        # TypeScript build + unit tests
npm run app                      # launch the desktop app (MCP on 127.0.0.1:9510)
npm run test:electron            # end-to-end, with the app running
npm run test:idle                # idle behaviour and restore, headless Chrome
cd cli && python -m unittest discover -s tests
npm run test:demo                # waymark demo --auto against the real app, on a random port with its own data
```

With the app running, `waymark demo` (after `pip install -e ./cli`) is the quickest way to see the agent, pause and ledger paths working together.

On Linux without a display, run the app with `xvfb-run -a`. Set `WAYMARK_ELECTRON_ARGS="--no-sandbox"` if Electron's sandbox is unavailable.

The headless-Chrome tests use `browser.executablePath: "auto"`, which takes the Chrome named in `WAYMARK_CHROME` and
otherwise looks in the usual install paths (Chrome, Chromium, Edge). Set `WAYMARK_CHROME=/path/to/chrome` where Chrome
lives elsewhere.

## Guidelines

- Keep low-level work in the browser and out of the model. New features should make agents emit less, not more.
- New behaviour models and solvers belong behind a capability slot (`src/capabilities/`). Read [docs/plugins.md](docs/plugins.md) first.
- Never log secrets. Fill values, passwords, OCR answers and cookies must stay out of the ledger and out of tool results.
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
