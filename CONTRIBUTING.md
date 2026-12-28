# Contributing to Waymark Browser

[简体中文](CONTRIBUTING.zh-CN.md) · [Roadmap](ROADMAP.md)

Issues, discussions and pull requests in English or Chinese are welcome.

## Getting started

- Try the [local demo](docs/quickstart/README.md#run-the-local-demo). Open a Trial report and tell us how far you got. Remove personal details from the output first.
- Pick a [roadmap item](ROADMAP.md) or an issue labelled `good first issue`. Comment on an issue before starting work. If you stop, let others know.
- To propose a provider, see the [plugin guide](docs/plugins.md) and [examples](examples/plugins/). Describe its dependencies and what data it receives. Review any code you install. A workflow module needs a manifest and approval for its code hash.

For larger changes, discuss the approach in an issue or draft pull request first. Some numbers in old source comments, regression test names and fixtures belong to a separate development tracker. Check the public issue before linking or closing it.

## From clone to demo to tests

Use Git, Node.js 22.13 or newer and Python 3.9 or newer. In the first terminal, start the app from source. The first `npm ci` downloads Electron.

```sh
git clone https://github.com/guangxiangdebizi/waymark-browser
cd waymark-browser
npm ci
npm run app
```

In a second terminal in the same directory, activate a Python virtual environment and install the CLI from your checkout. Use a test profile and local demo data.

```sh
python -m pip install -e ./cli
waymark demo
waymark demo --auto
```

The first demo lets you pause an agent and edit a mock ticket in the same tab. The second checks the handover automatically. A successful run prints `demo --auto: OK`.

Run the build and checks from the repository root.

```sh
npm run build
npm run lint:arch
npm run lint:size
npm test
python -m unittest discover -s cli/tests
```

Run the end-to-end check closest to your change. [package.json](package.json) lists the commands.

| Change | Check |
|---|---|
| Agent tools in the running desktop app | `npm run test:electron` uses the app on port 9510. `npm run test:electron:isolated` starts its own. |
| CLI demo or startup | `npm run test:demo` starts an isolated app. `npm run test:start` covers startup failures and a second launch. |
| Agent actions, input or accounts | `npm run test:agents`, `npm run test:input` or `npm run test:accounts` |
| Window, console or schedules | `npm run test:window`, `npm run test:pages` or `npm run test:schedules` |
| Translations | `npm run test:i18n` and the [localization guide](docs/localization.md) |
| Benchmarks | `npm run test:bench` includes browser tests. |
| Windows installer | `npm run installer` and the [installer guide](docs/windows-installer.md) |

Use `node scripts/run-e2e.mjs NAME` for a single case from a group. Register new end-to-end files in a group or explain manual checks in [release-checks.json](scripts/release-checks.json). [The release contract](tests/contract_release_docs.test.ts) checks coverage, tool names, documented paths and versions.

Set `WAYMARK_PYTHON` to select the demo interpreter and `WAYMARK_CHROME` to point at Chrome outside the usual installation paths. On Linux without a display, use `xvfb-run -a` for window tests. Specify the engine when a test needs Electron tabs. A fresh profile may use an installed Chrome.

## Compare with Waymark Range

Use [Waymark Range](https://github.com/guangxiangdebizi/waymark-range) when changing a [persona](docs/profiles.md), browser launch switches or keyboard and pointer input. It records what a website can observe.

1. Follow the setup in the Range repository. Use disposable profiles without saved accounts. Keep the machine, browser version and test page the same where possible.
2. Visit the page in ordinary Chrome, then in Waymark before and after the change. Repeat the same interactions. Change one setting at a time.
3. Compare the fields relevant to the change, such as a language reported by the page or the sequence of input events. Explain any difference you expected and any that surprised you.
4. Include a short, sanitized comparison in the pull request. Leave out raw captures, IPs, device identifiers and session data. Turn the case into a repeatable local test where possible. See [persona](tests/persona_coherence.test.ts) and [input](tests/input_events.test.ts) examples.

## Pull requests

- Keep one change per pull request. Explain the problem, link the public issue if there is one and list the checks you ran. Include redacted screenshots for UI changes.
- Follow the [module boundaries](docs/architecture.md#1-module-boundaries). Keep low-level browser work in the runtime. Check the shell's content security policy with [dashboard tests](tests/dashboard.test.ts).
- Cover new behaviour with a test. For a bug, show that it fails before the fix. Check what reaches the agent and what reaches the [ledger](docs/provenance.md) separately. Treat page content as untrusted. Use synthetic secrets to check redaction of passwords, card numbers, codes, cookies and typed values in stored records.
- Update both README languages and relevant guides when behaviour changes. Flag any translation still needed. Use small commits with English messages. Leave build output, local settings and personal data out of the patch.

## Releasing

Maintainers keep the version in `package.json`, both root entries in `package-lock.json`, `npm/package.json` and `cli/src/waymark_browser/__init__.py` in sync. Update [the changelog](CHANGELOG.md) with upgrade steps. The `vX.Y.Z` tag must match. Check the [release workflow](.github/workflows/release.yml) and [verification steps](docs/release-verification.md) for the PyPI package, GitHub archive, manifest, checksums and test evidence.
