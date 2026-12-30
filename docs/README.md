# Waymark documentation

Choose a job to find the instructions, screenshots and source behind it.

**English** · [简体中文](README.zh-CN.md)

- [Start here](#start-here) · [Connect an agent](#connect-an-agent) · [Use several accounts](#use-several-accounts)
- [Collect on a schedule](#collect-on-a-schedule) · [Run several agents](#run-several-agents) · [Control and safety](#control-and-safety)
- [Write a program](#write-a-program) · [Run on a server](#run-on-a-server) · [Upgrade and recover](#upgrade-and-recover) · [Contribute](#contribute)

## Start here

- [Install Waymark and try handing a tab back and forth](quickstart/README.md)
- [Walk through the console in pictures](guide/tour.md)
- [Find a feature, command or supported engine](guide/features.md)
- [Choose a language or add translations](localization.md)
- [Install on a Mac that has nothing prepared](quickstart/macos.md)
- [Check what a Windows installer contains and how to verify one](windows-installer.md)

## Connect an agent

- [Connect Claude Code on macOS](quickstart/macos-claude-code.md)
- [Connect Codex on macOS](quickstart/macos-codex.md)
- [Connect Claude Code on Windows](quickstart/windows-claude-code.md)
- [Connect Codex on Windows](quickstart/windows-codex.md)
- [Connect an AI application](client-setup.md)
- [Choose the tools a client sees and request more as needed](tool-profiles.md)
- [Follow a tab in the console and arrange windows](live-view.md)

## Use several accounts

- [Separate cookies, devices and browser engines](profiles.md)
- [Decide when a saved sign-in can be reused](protected-login.md)
- [Check whether a site still recognizes a signed-in account](auth-status.md)
- [Select a proxy, assign a pool node or rotate it](proxy.md)
- [Preview how Waymark reaches a site or a proxy node](network-rules.md)
- [Diagnose pool startup and connection failures](managed-pool.md)
- [Diagnose name resolution for proxy nodes](adaptive-node-dns.md)
- [Move a profile between computers through your own storage](sync.md)

## Collect on a schedule

- [Track prices, posts, keywords, rankings or page changes](strategies.md)
- [Turn a script of your own into an automation](mounting.md)
- [Fill in a job, schedule it and inspect the result](recipes.md)
- [Create, pause and review recurring workflows](scheduled-workflows.md)
- [Turn repeated steps into a reusable script](scripts.md)
- [Send results and requests for help to a chat](notifications.md)
- [Package and install automations, providers and site definitions](plaza.md)

## Run several agents

- [Share a session, protect drafts and review writes](shared-control.md)
- [Change several accounts, schedules or tabs together](several-at-once.md)
- [Trace a step back to its page and inspect usage](provenance.md)
- [Manage background tabs, caches and idle accounts](memory.md)

## Control and safety

- [Limit local clients with access tokens](access.md)
- [Control file access and history](security.md)
- [Check how keys and credentials are protected](secret-store.md)
- [Find, retain or delete local records](local-data.md)
- [See what was requested and what a site returned](network-record.md)
- [Find files saved by a site or an agent](downloads.md)

## Write a program

- [Use the Python SDK and command line](../cli/README.md)
- [Use the JavaScript SDK from a checkout](../npm/README.md)
- [Find out which targets accept actions](channels.md)
- [Read named fields from a page](extract.md)
- [Check when page scripts are permitted](page-scripts.md)
- [Connect a DevTools client to an existing profile](external-programs.md)
- [Return control to a trusted chat after a login](host-login.md)
- [Follow how browser input is delivered](input-port.md)
- [Replace a provider or write a workflow](plugins.md)

## Run on a server

- [Run the Chromium server without a desktop](quickstart/README.md#desktop-app-and-chromium-server)
- [Bring Waymark back after a restart](service.md)
- [Keep a session on the same instance during updates](rollout-routing.md)

## Upgrade and recover

- [Upgrade from 0.10.0](../README.md#upgrading-from-0100) · [Changelog](../CHANGELOG.md)
- [Back up profiles and settings and rehearse a restore](backup.md)
- [Verify downloads and see which checks ran](release-verification.md)

## Contribute

- [Follow a click through the code and find the tests](guide/architecture.md)
- [Set up a checkout and propose a change](../CONTRIBUTING.md)
- [Compare one browser setting at a time](experiments.md)
- [Read the form benchmark and its limits](benchmark-agentshield.md)

<details>
<summary><b>Early design notes</b></summary>

These describe earlier decisions. Check the current guide before relying on them.

- [Original architecture outline](architecture.md)
- [Review of the browser foundation](design-review.md)
- [Desktop concept](desktop-app.md)
- [Original requirements](requirements.md)
- [Earlier compatibility matrix](neo-compatibility.md)
- [Console changes in 0.9](design/frontend-0.9-CHANGES.md)
- [Console follow-ups for 0.9](design/frontend-followups-0.9.md)
- [Review notes for 0.9](design/issues-0.9.md)
- [Earlier tab group, window and skill APIs](design/neo2-CHANGES.md)

</details>

---

Next → [Console tour](guide/tour.md) · [Project home](../README.md)
