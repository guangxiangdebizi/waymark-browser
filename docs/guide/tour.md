# Console tour

See where to answer an agent, check the account it used and find a scheduled result.

**English** · [简体中文](tour.zh-CN.md) · [Documentation](../README.md)

- [Home and tasks](#home-and-tasks) · [Schedules and automations](#schedules-and-automations) · [Accounts and network](#accounts-and-network)
- [Agents and results](#agents-and-results) · [Settings and approvals](#settings-and-approvals) · [Dark and narrow layouts](#dark-and-narrow-layouts)

Start Waymark and open **Home** in the console. The screenshots use demo data from different sessions of 0.40.2 and 0.41.0. Replace `ID` with the relevant identifier. HTTP examples require the appropriate [local access](../access.md).

## Home and tasks

### Home

<img src="../images/v040/en/home.png" width="940" alt="Home with two requests for help, active tasks and the next scheduled runs">

Start with **Needs you**. One site asks for a new sign-in and another shows a puzzle. Choose **Take over**, handle the page and choose **Done**. Use **Watch** to follow a running task without taking control.

**Related controls** · `waymark status` and `waymark tasks`.

<details>
<summary><b>Runs</b></summary>

<img src="../images/v040/en/history.png" width="940" alt="Task list with filters for status, client and site">

Filter by **Failed** or by agent. Open the row with the right site and start time. Several runs can share a name.

**Related controls** · `waymark tasks`.

</details>

<details>
<summary><b>One task</b></summary>

<img src="../images/v040/en/task.png" width="940" alt="Weekly price report with controls, tabs and a timeline of steps">

Check the client, tabs and failures. Use **Copy task ID** to follow the same run from a terminal. **Stop task** ends the work. It cannot undo actions already sent to a site.

**Related controls** · Use `waymark task ID` with the task ID. To inspect one event, pass its event ID to `waymark trace ID`.

</details>

<details>
<summary><b>Tabs</b></summary>

<img src="../images/v040/en/tabs.png" width="940" alt="Loaded, suspended and unopened tabs with their tasks and accounts">

Search by title or task. Check the account and last use before choosing **Look and tidy up**. Reopen a suspended tab to load it again.

**Related controls** · `waymark tabs` or the MCP tool `tabs`.

</details>

<details>
<summary><b>Downloads</b></summary>

<img src="../images/v040/en/downloads.png" width="940" alt="Files grouped by date with arriving, saved, incomplete and quarantined states">

Search by file, site or task. Check that a transfer finished. Leave quarantined programs alone until you have checked the source.

**Related controls** · `waymark downloads` or the MCP tool `download`.

</details>

## Schedules and automations

### Schedules

<img src="../images/v040/en/schedules.png" width="940" alt="Recurring jobs with their previous result, next run and plan">

Compare the last outcome with the next run. Open the plan to inspect its results. Keep Waymark running or arrange [automatic startup](../service.md).

**Related controls** · `waymark schedules list` or the MCP tool `schedules`.

<details>
<summary><b>New schedule</b></summary>

<img src="../images/v040/en/schedule-new.png" width="940" alt="Form for a daily page visit with an account, time and time zone">

Select **New schedule**. Choose what to run, enter a URL and check the account. Its sign-in, route and engine will be used. Confirm the time zone before saving.

**Related controls** · `waymark schedules create --help` explains how to supply a plan file.

</details>

<details>
<summary><b>Automations</b></summary>

<img src="../images/v040/en/automations.png" width="940" alt="Five watch cards, the Skills tab and other automations">

Pick a public source you may collect from. **Set up…** opens the strategy form. Choose **Prices** for products or **Changes on pages** for a notice. The name of an automation opens its own page: when it runs, its last result and every run.

**Related controls** · `waymark recipes list`.

</details>

<details>
<summary><b>Watch a section</b></summary>

<img src="../images/v040/en/strategy.png" width="940" alt="Changes on pages form with links, a heading, notifications and frequency">

Put each link on its own line. Copy a heading exactly, or leave it blank for the whole page. Set how often to check. The checked box alone cannot deliver a message until you add a destination. Choose **Start** to record the first reading.

**Related controls** · `waymark recipes show watch.pages` and `waymark recipes schedule --help`.

</details>

## Accounts and network

### Accounts

<img src="../images/v040/en/accounts.png" width="940" alt="Accounts grouped by use, with exits and tab counts">

Choose **New account** to separate a site's logins. Filter by **Needs you** to find an account with a refused sign-in.

**Related controls** · `waymark profiles` or the MCP tool `profiles`.

<details>
<summary><b>One account</b></summary>

<img src="../images/v040/en/account.png" width="940" alt="Account panel showing the browser engine, exit, schedules, sign-ins and recent tasks">

Check the engine and active tasks before changing an exit. **Open** uses this profile. Follow a schedule link to see what depends on it.

**Related controls** · `waymark profiles` and `waymark profiles --help` for configuration.

</details>

<details>
<summary><b>Proxies</b></summary>

<img src="../images/v040/en/network.png" width="940" alt="Proxy pool with node delays, regions, protocols and accounts using each node">

Add or refresh a subscription you trust. Choose **Test** to measure delay. Check **Used by** before changing an assignment.

**Related controls** · `waymark network nodes` and `waymark network test`.

</details>

<details>
<summary><b>Network rules</b></summary>

<img src="../images/v040/en/rules.png" width="940" alt="Rules in priority order with an address, account and purpose to test">

The first enabled match wins. Under **Try an address**, select the account and purpose, then **Show the way**. This previews the route without visiting the site. Plain direct and system profiles skip pool rules.

**Related controls** · `waymark network rules get` and `waymark network rules explain --target https://example.com --profile default --purpose browser`.

</details>

<details>
<summary><b>Sign-ins</b></summary>

<img src="../images/v040/en/sign-ins.png" width="940" alt="Masked usernames with site, account, last use and sign-in status">

Find a paused or refused entry by site. Check which account it belongs to. Use **Settings** to change whether an agent may use saved logins.

**Related controls** · `waymark passwords --list` in your own terminal.

</details>

## Agents and results

### Connected agents

<img src="../images/v040/en/agents.png" width="940" alt="Local MCP address, a search field, and AI apps grouped by whether they use Waymark, are configured or can be connected">

Find your AI app by name. **Connect** writes its settings and keeps a backup. For apps under **Import in app**, copy the configuration and add it there. Restart the app, then use **Check connection** to see whether it really uses Waymark. The [setup guide](../client-setup.md) lists every app. Use the address shown on **your** computer, and reconnect after enabling tokens.

**Related controls** · `waymark clients` checks registrations.

<details>
<summary><b>Insights</b></summary>

<img src="../images/v040/en/insights.png" width="940" alt="Success rate and estimated tokens on top, then the steps of each day by agent beside the latest failures">

Choose an interval. Select an agent under the chart to see only its work, and open a recent failure to see that step. Check the failures before using **Export**. Token and time savings are estimates. Reported usage is shown separately.

**Related controls** · `waymark dashboard` opens this view. `waymark stats` gives a summary.

</details>

<details>
<summary><b>Search everything</b></summary>

<img src="../images/v040/en/search.png" width="940" alt="A search for report returns tasks, a schedule, tabs and settings">

Use **Search everything** above **Home** to find work across sections. Pick a task for its timeline or a schedule for the recurring plan. This differs from the address box on Home.

**Related controls** · Console search spans sections. `waymark sessions --query report` searches session records only.

</details>

## Settings and approvals

### General

<img src="../images/v040/en/settings.png" width="940" alt="Language, time zone, theme, interface style and spacing">

Search settings or choose a section. Adjust spacing and layout. The display time zone also applies to new schedules. It leaves a profile's site-facing time zone alone.

**Related controls** · `waymark ui` for interface preferences and `GET /api/settings` for settings.

<details>
<summary><b>Asking me</b></summary>

<img src="../images/v040/en/settings-asking.png" width="940" alt="Help notifications, a risk-review choice and an empty destination list">

Set when an agent should stop and ask. The example asks before publishing, paying or deleting. The default is **guard**. Test a notification before relying on it.

**Related controls** · `GET /api/safety` and `waymark confirm` for pending decisions.

</details>

<details>
<summary><b>A request to publish</b></summary>

<img src="../images/v040/en/approval.png" width="940" alt="A pending Publish click with editable text, a countdown and three choices">

Read the site, task and exact text. Edit if needed. Choose **Allow this once**, **Decline** or **Deny, I’ll do it**. No answer counts as a refusal.

**Related controls** · `waymark confirm` lists requests. [Review the decision commands](../shared-control.md).

</details>

<details>
<summary><b>How it acts</b></summary>

<img src="../images/v040/en/settings-acting.png" width="940" alt="Page highlighting, input protection, ambient pointer and protected sites">

Choose whether a working page is highlighted and whether your input waits during an action. Protect sites where idle activity could cause trouble.

**Related controls** · `GET /api/settings` for activity settings and `waymark plugin slots` for providers.

</details>

<details>
<summary><b>Saved sign-ins</b></summary>

<img src="../images/v040/en/settings-signins.png" width="940" alt="Separate choices for saving, reuse, approval and session recovery">

Choose **Ask me first** for each reuse. Turning off saving alone leaves previously saved logins. Sign out on the site to end a live session.

**Related controls** · `waymark passwords --approval ask` or `waymark passwords --enabled off`.

</details>

<details>
<summary><b>Storage and sync</b></summary>

<img src="../images/v040/en/settings-storage.png" width="940" alt="Retention controls, disk use, cleanup and importing a synced account">

Set separate retention periods for task history, result files and original site content. Review disk use before cleanup. [Back up](../backup.md) important work before moving accounts.

**Related controls** · `waymark sync` for profile status and `waymark prune --help` for trace cleanup.

</details>

## Dark and narrow layouts

<details>
<summary><b>Dark theme</b></summary>

<img src="../images/v040/en/dark.png" width="940" alt="Home in dark mode with the same tasks and requests for help">

Choose **Settings → General → Theme** and pick **Dark** or **Match system**. Use **Take over** just as in the light layout.

**Related controls** · `GET /api/settings` reads the theme and `waymark tasks` lists work.

</details>

### Phone layout

<img src="../images/v040/en/phone.png" width="350" alt="Narrow Home with help requests above active tasks and bottom navigation">

On a narrow screen, switch pages at the bottom. **More** opens the other sections. Choose **Watch** to follow one task.

**Related controls** · `waymark tasks`.

<details>
<summary><b>Review on a narrow screen</b></summary>

<img src="../images/v040/en/phone-approval.png" width="350" alt="Publish confirmation above the bottom edge with editable text and a countdown">

Read the draft before tapping a choice. The same request can appear on more than one surface. The first answer settles it. This layout alone does not give a remote phone access to the local port.

**Related controls** · `waymark confirm` or `GET /api/safety/pending`.

</details>

---

Next → [Feature reference](features.md) · [Architecture](architecture.md)
