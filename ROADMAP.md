# Roadmap

[简体中文](ROADMAP.zh-CN.md) · [Contributing](CONTRIBUTING.md) · [Help wanted](https://github.com/guangxiangdebizi/waymark-browser/labels/help%20wanted)

These are suggestions for contributions. Look for an open issue before you start. If you find none, describe the change in a feature request.

## What you can use in 0.40.2

- Give an action an `expect` check, target a control by role and name, or run several steps with `batch`. Request changes with `snapshot` and `since`. Skip unchanged text with `read` and `ifNoneMatch`. See the [examples in the tests](tests/incremental_and_scripts.test.ts).
- Restore a workspace without loading all its pages on startup. The [workspace test](tests/workspace_slider_pointer.test.ts) also covers a slider inside nested frames and the agent pointer.
- Turn repeated work into [scripts](docs/scripts.md) or [recipes](docs/recipes.md) and run it on a schedule.
- Compare [page representations](benchmarks/representation/README.md) or run the [ablation harness](benchmarks/ablation/README.md). The [old character estimates](benchmarks/tokens/README.md) measure the size of tool replies only.

For changes since 0.10.0, see the [changelog](CHANGELOG.md).

## Good first issues

### Quickstart for Linux

The [quickstarts](docs/quickstart/README.md) cover Windows and macOS. Try Codex or Claude Code on an Ubuntu desktop with a fresh installation. Use a local demo ticket. Record the commands, versions, any extra packages and the step where you needed them. Link the guide from the index and state what you verified.

### Check macOS on a real Mac

Follow a [macOS guide](docs/quickstart/macos-codex.md) with your coding agent. Pause the agent during the demo, edit the same ticket and find the original step in the Agent manager. Check window controls, keyboard shortcuts and the Edit menu. Report the macOS version, chip and the result of each check. Remove identifying details from screenshots.

### Check an `auth_status` recipe

Some [site packs](src/core/plaza/packs/) still mark their sign-in check `verified: false`. Pick one for a site you use. Follow [the verification steps](docs/auth-status.md) with separate signed-in and signed-out profiles. Check both results before updating the pack. Add a synthetic case to [the probe tests](tests/auth_probe.test.ts) if the matching rule changes. Keep account details and responses on your computer.

### Translate a quickstart

The [interface](docs/localization.md) includes Traditional Chinese. The [quickstart index](docs/quickstart/README.md) offers English and Simplified Chinese. Translate one path into a language you use. Keep commands and diagnostic messages literal. Ask another speaker to follow the steps, then link the translation from the index.

## Browser and plugin work

### Test a change with Waymark Range

[Waymark Range](https://github.com/guangxiangdebizi/waymark-range) records what a website sees. Pick a change to a persona, a launch switch or an input provider. [Compare ordinary Chrome and Waymark](CONTRIBUTING.md#compare-with-waymark-range) and capture the difference in a local regression test. Start with [persona tests](tests/persona_coherence.test.ts) or [input tests](tests/input_events.test.ts).

### Add a plugin example

Use the [plugin contracts](docs/plugins.md) and [examples](examples/plugins/) to add a keyboard provider or another OCR engine. Include a setup example and a test with synthetic input. Document dependencies, licences, what data the provider receives and what happens when it is unavailable.
