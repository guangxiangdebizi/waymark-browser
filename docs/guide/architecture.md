# How Waymark works

Follow one browser action from the caller to the record on disk, then find the code and tests that own each decision.

**English** · [简体中文](architecture.zh-CN.md) · [Documentation](../README.md)

[Overview](#overview) · [One click](#one-click) · [Four more paths](#four-more-paths) · [Modules](#modules) · [Plugins](#plugins) · [State and upgrades](#state-and-upgrades) · [Trust](#trust) · [Where do I change it?](#where-do-i-change-it)

## Overview

A **profile** holds one browser identity and its site data. A **task** groups work for a caller. Two tasks can use different tabs in the same profile and still share a site's shopping cart. The **ledger** records who did what and what page information was available.

```mermaid
flowchart TB
    P["Person"] --> W["Window and console"]
    A["Agent"] --> M["MCP"]
    C["Program"] --> K["CLI or SDK"]
    C --> H["HTTP"]
    K --> H
    K --> M
    W --> G["Control access and task ownership"]
    M --> G
    H --> G
    G --> S["Schedules and recipes"]
    G --> B["Perception, actions and challenges"]
    S --> B
    B --> E["Electron window<br/>Chrome, Edge, Chromium<br/>Firefox or Camoufox"]
    E --> N["Profile route"]
    N --> R["Pool and network rules"]
    R --> T["Websites"]
    N --> T
    B -.-> D[("Profiles and ledger")]
    B -.-> V[("Sign-in vault and secrets")]
```

The arrows show work moving through the system. Human input can also go straight to a tab. The CLI and SDK use the local control interfaces. A scheduled job can run without an agent connected. The desktop window is Electron even when a profile opens pages in another browser.

## One click

Ask an agent to click a button it found in a snapshot. Keep the tab ID and the reference from that snapshot together. The next page can have a different button in the same place.

```mermaid
sequenceDiagram
    participant A as Agent
    participant M as MCP
    participant B as Browser runtime
    participant L as Ledger
    A->>M: act with page, click and ref
    M->>M: Check access and task status
    M->>B: Route to the browser channel
    B->>B: Resolve tab and target, check safety
    B->>L: Record started and snapshot basis if available
    B->>B: Dispatch input and observe the page
    B->>L: Record success or failure
    B-->>M: Outcome or error
    M->>L: Record mcp.call
    M-->>A: Tool reply
```

This is the path for a click that reaches dispatch. A refusal can return earlier. If a timeout comes after input was sent, check the site before retrying. A second click could place a second order.

<details>
<summary><b>Trace the call in source</b></summary>

1. The [MCP pipeline](../../src/mcp/pipeline.ts) attaches the actor and call ID, checks rights, the deadline and whether the task is stopped or held by a person.
2. The [act tool](../../src/mcp/tools/actions.ts) calls the [channel dispatcher](../../src/channels/Channels.ts). The only built-in [channel](../../src/channels/builtin.ts) uses [browserChannel](../../src/browser/browserChannel.ts) to reach [BrowserRuntime](../../src/browser/BrowserRuntime.ts).
3. [ActionRunner](../../src/browser/actions/ActionRunner.ts) resolves the page, checks references and runs the guards. The [safety gate](../../src/browser/actions/ActionSafetyGate.ts) looks at the actual target. An explicit dry run takes an earlier branch.
4. Before input, the runner checks the write guard again. Its event can include both `basisSnapshotId` and `basisSnapshotHash`. After input it records the observed state or failure. The pipeline records the tool call separately. [Provenance](../provenance.md) connects these records in Agent manager.

</details>

## Four more paths

### A write that needs approval

In `review-writes` mode a recognized submission can stop here. [Shared control](../shared-control.md) describes what the detector can miss.

```mermaid
flowchart TD
    A["Inspect target and draft"] --> Q["Ask outside the web page"]
    Q --> D{"First answer"}
    D -->|Denied or expired| X["Stop"]
    D -->|Approved| R["Check target and shared work again"]
    R -->|Changed or blocked| X
    R -->|Still allowed| W["Send approved input and record the decision"]
```

[PendingConfirmStore](../../src/tasks/PendingConfirmStore.ts) settles the request once. The person can answer in the UI or with `waymark confirm`. A caller cannot approve its own action by adding an argument. An agent with unrestricted shell access is a different risk. The guard for agent actions does not put internal recipe or challenge steps through the same human review. Check a recipe's grants before scheduling it.

### A scheduled collection

1. Choose **Changes on pages** and a heading. The [recipe interface](../../src/schedules/recipePlans.ts) checks the installed version, inputs and required grants when saving the plan.
2. The [scheduler](../../src/schedules/scheduler.ts) picks due work subject to capacity and [site pacing](../../src/schedules/pace.ts). Built-in public collection strategies use their own visitors. A plan tied to a named account must find that account.
3. The [recipe service](../../src/ecosystem/recipes/service.ts) runs the steps and keeps the full result in its [journal](../../src/ecosystem/recipes/journal.ts). The schedule stores the recipe run ID. Use `waymark recipes runs --run ID` to follow either ID. Compare the next reading with the first. A failed read is not evidence that the text disappeared.

<details>
<summary><b>How to follow a run across two records</b></summary>

```mermaid
flowchart TD
    F["Save a watch"] --> D["Wait for the next scheduled time"]
    D --> C["Check capacity and site pacing"]
    C --> R["Run the strategy with visitors"]
    R --> J["Recipe journal with full result"]
    R --> H["Schedule history with run ID"]
    H -.-> J
```

The [scheduler](../../src/schedules/scheduler.ts) accounts separately for visitors, workflow modules and ordinary page jobs. The dotted line is the lookup by run ID.

</details>

### A request through the proxy pool

[Profile routing](../../src/profiles.ts) chooses the proxy plan. For pool traffic the [local listener](../../src/browser/network/poolIngress.ts) passes the profile, purpose and destination host to [RoadRuntime](../../src/browser/network/roadRuntime.ts). The first matching enabled rule chooses how to reach the assigned node. The runtime checks limits and availability, tries permitted alternatives and can block the request. The node connects onward to the site.

**Try an address** previews that decision without opening the URL. `pool:none` applies the rules without a pool node. Plain `direct` and `system` leave the pool and its rules. See [network rules](../network-rules.md) and [proxy routing](../proxy.md).

<details>
<summary><b>Which rule wins and when traffic stops</b></summary>

```mermaid
flowchart TD
    A["Pool request"] --> B{"First enabled match?"}
    B -->|Yes| C["Use the matching rule"]
    B -->|No| D["Profile override or default route"]
    C --> E{"Check route"}
    D --> E
    E -->|Usable| F["Assigned node or own line"]
    E -->|Alternative allowed| G["Try the next route"]
    G --> E
    E -->|Blocked or exhausted| X["Stop"]
    F --> T["Website"]
```

[Matching](../../src/core/roadPolicy.ts) uses the first applicable rule. A fallback is a route listed by that rule. It does not restart the search at the next rule.

</details>

### An account over time

**Create** a [profile](../profiles.md) for a separate cookie store. **Sign in** on the site. A saved password and the site's current session have different lifetimes. **Park** an idle profile to release its browser resources. Sign out on the site to end the session.

**Sync** is optional. [Profile sync](../sync.md) fetches before opening and sends encrypted changes after closing. Resolve conflicts before switching computers. **Upgrade** with a separate backup and the original key store. The next startup checks stored formats before reopening work.

<details>
<summary><b>Opening and closing a synced account</b></summary>

```mermaid
flowchart TD
    A["Create profile"] --> O["Open and sign in"]
    O --> P["Finish work and park profile"]
    P --> Y["With sync enabled, send encrypted data"]
    Y --> N["Before the next open, fetch changes"]
    N --> C{"Conflict?"}
    C -->|Yes| R["Resolve versions"]
    R --> O
    C -->|No| O
```

The [sync service](../../src/sync/service.ts) participates in browser opening and closing. A profile can reopen with a valid session. The site decides whether to ask for a new login.

</details>

## Modules

The arrows above are runtime calls. The [import rules](../../.dependency-cruiser.cjs) put source files in layers. A file may import its own layer and earlier layers without cycles. The table runs from the bottom up. Follow the links to the source folders, main files and representative tests.

<details>
<summary><b>Source map by responsibility and allowed dependencies</b></summary>

| Module and main files | Responsibility | May import | Guide and test |
|---|---|---|---|
| [core](../../src/core/) · [config](../../src/config.ts), [profiles](../../src/profiles.ts), [state](../../src/core/state/registry.ts) | Settings, contracts, identity, keys and storage formats | Core only | [Data](../local-data.md) · [upgrade](../../tests/state_upgrade.test.ts) |
| [audit](../../src/audit/) · [AuditLog](../../src/audit/AuditLog.ts), [Actor](../../src/audit/Actor.ts) | Attribute calls and store events | Through audit | [Records](../provenance.md) · [ledger](../../tests/audit.test.ts) |
| [capabilities](../../src/capabilities/) · [registry](../../src/capabilities/CapabilityRegistry.ts), [sync/storage](../../src/sync/storage/) | Register providers and storage backends | Through capabilities | [Plugins](../plugins.md) · [providers](../../tests/capabilities.test.ts) |
| [browser](../../src/browser/) · [perception](../../src/browser/perception/RuntimePerception.ts), [actions](../../src/browser/actions/ActionRunner.ts), [engine leases](../../src/browser/engine/EngineLeases.ts) | Read pages, deliver input and manage engines | Through browser | [Input](../input-port.md) · [outcomes](../../tests/action_outcome.test.ts) |
| [browser/network](../../src/browser/network/) · [Pool](../../src/browser/network/Pool.ts), [roads](../../src/browser/network/roads.ts) | Select a node and reach it | Through browser | [Rules](../network-rules.md) · [routing](../../tests/network_roads.test.ts) |
| [browser/shard](../../src/browser/shard/) · [coordinator](../../src/browser/shard/ShardCoordinator.ts), [router](../../src/browser/shard/ProfileShardRouter.ts) | Assign each profile to one worker and retain page IDs | Through browser | [Profiles](../profiles.md) · [workers](../../tests/userdata_lock_and_shards.test.ts) |
| [tasks](../../src/tasks/) · [TaskStore](../../src/tasks/TaskStore.ts), [HumanHelp](../../src/tasks/HumanHelp.ts) | Group sessions, track steps and ask for help | Through domain | [Control](../shared-control.md) · [tasks](../../tests/backend_tasks.test.ts) |
| [channels](../../src/channels/) · [registry](../../src/channels/ChannelRegistry.ts) | Match targets with supported operations | Through domain | [Channels](../channels.md) · [dispatch](../../tests/channels.test.ts) |
| [challenge](../../src/challenge/) · [broker](../../src/challenge/ChallengeBroker.ts), [classifier](../../src/challenge/classifier.ts) | Recognize checks and coordinate responses | Through domain | [Providers](../plugins.md) · [rechecks](../../tests/challenge_recheck.test.ts) |
| [schedules](../../src/schedules/) · [scheduler](../../src/schedules/scheduler.ts), [store](../../src/schedules/store.ts) | Decide what runs when and keep results | Through domain | [Recipes](../recipes.md) · [schedules](../../tests/schedules.test.ts) |
| [ecosystem](../../src/ecosystem/) · [plugins](../../src/ecosystem/PluginRuntime.ts), [recipe runner](../../src/ecosystem/recipes/runner.ts) | Load packages and run granted workflows | Through domain | [Packages](../plaza.md) · [recipes](../../tests/recipe_runner.test.ts) |
| [insights](../../src/insights/) · [Provenance](../../src/insights/Provenance.ts), [Insights](../../src/insights/Insights.ts) | Reconstruct decisions and summarize usage | Through domain | [Insights](../provenance.md) · [basis](../../tests/provenance.test.ts) |
| [sync](../../src/sync/) · [service](../../src/sync/service.ts), [claims](../../src/sync/claims.ts) | Coordinate profile versions and competing writers | Through domain. Storage is in capabilities | [Sync](../sync.md) · [conflicts](../../tests/sync_contention.test.ts) |
| [mcp](../../src/mcp/) · [server](../../src/mcp/server.ts), [pipeline](../../src/mcp/pipeline.ts) | Expose tools and enforce call limits | Through adapters except web | [Profiles](../tool-profiles.md) · [lists](../../tests/mcp_tool_profiles.test.ts) |
| [http](../../src/http/) · [server](../../src/server.ts), [access](../../src/http/accessControl.ts), [web](../../src/web/console.ts) | Serve the console and control endpoints | Through adapters including web | [Access](../access.md) · [rights](../../tests/access_policy.test.ts) |
| [app](../../src/app/) · [desktop](../../src/app/desktopMain.ts), [shell](../../src/app/shell/), [server entry](../../src/index.ts) | Start the app, windows and services | All layers except web directly | [Tour](tour.md) · [tabs](../../tests/shell_strip.test.ts) |

The domain rows share one layer. `sync/storage` belongs to capabilities. Only HTTP, web and `server.ts` may import web. The rules also reserve a desktop layer parallel to browser, with no imports between those two. The Electron shell lives in app. The reserved layer has no source folder in this release.

`npm run lint:arch` also checks [source gates](../../scripts/check-arch-gates.mjs) and [storage gates](../../scripts/state-gates.mjs). Use the atomic writer for replacement, the secret-aware settings writer and an approved SQLite store. Keep channel and input-plan contracts type-only. Local Playwright CDP connections must specify `isLocal: true`.

</details>

### Splitting work between processes

The default `engine.shards` is `1`. With `auto` or a larger number the [coordinator](../../src/browser/shard/ShardCoordinator.ts) keeps MCP, HTTP, ownership and the ledger in one place. Workers run browsers. In the desktop app the default profile stays in the shell. On a headless server all profiles can run on workers.

## Plugins

A slot selects **how** to perform one operation. A workflow describes **what** to do. A site pack supplies data about a site. Changing a pointer provider does not grant permission to submit a form.

<details>
<summary><b>All provider slots</b></summary>

| Job | Slots in the [registry](../../src/capabilities/slots.ts) |
|---|---|
| Move and enter text | `pointer`, `scroll`, `keyboard`, `clipboard` |
| Plan movement and timing | `policy.input`, `pacing`, `idle`, `session.cadence` |
| Plan steps, assess actions and content | `policy.browser`, `policy.safety`, `discriminator.risk`, `discriminator.content` |
| Read a visual challenge | `ocr` |
| Send a notice or open sync storage | `notifier`, `sync.storage` |

The registry checks the provider's methods. See [plugin contracts](../plugins.md) for JavaScript modules and child processes, and [package grants](../plaza.md) for installation.

</details>

## State and upgrades

Back up the whole data directory and custom files **before** replacing the app. Keep access to the original operating system account and keyring. A copied JSON file can contain only references to secrets.

<details>
<summary><b>Default desktop paths relative to the app folder</b></summary>

| What | Where | Use |
|---|---|---|
| Profiles | `data/profiles.sqlite` and `data/electron-profile/` | Profile metadata and browser data. Custom folders can be elsewhere. |
| Settings | `data/electron-settings.json` | Desktop overrides, with `data/settings.json` read first when present |
| Ledger | `data/electron-audit/events.jsonl`, `snapshots/` and `screens/` beside the file | Step history and optional evidence |
| Sign-ins | `waymark-login.bin` in the profile folder | Sealed credentials, separate from cookies |
| Secrets | `data/secrets/` and `data/network/nodes.enc` | Protected settings and private nodes |
| Work | `data/tasks/` and `data/collected/` | Schedules, results and collected items |
| Upgrades | `waymark-state.json` in the browser data folder and `data/state-backups/` | Last formats and upgrade copies |

See [local data](../local-data.md), [secret storage](../secret-store.md) and [backup and restore](../backup.md) for retention and recovery.

</details>

[Startup](../../src/core/state/start.ts) opens the stores. [Upgrade code](../../src/core/state/upgrade.ts) compares the manifest with the registry, inventories existing stores, copies data before migration and checks for loss. A failed required copy blocks migration. Startup then protects secrets and retries unfinished folder cleanup. These checks run **after** setup. Keep a separate backup for rollback.

## Trust

- **Web pages** supply untrusted text, links and controls. A page cannot authorize an action. Browser-originated requests to the control port are restricted. A familiar label can still hide a submission.
- **Local programs** have full access in the default loopback mode. Protect the OS account. [Token mode](../access.md) limits callers by role and, where supported, profile. Treat a remote client holding a token as able to exercise its rights. Keep the listener local and protect any bridge you supply.
- **Plugins** execute with your user's privileges. Inspect code and imports before trusting a module hash. Recheck after changes. Review what a provider or notification channel sends elsewhere.
- **Records** may contain personal data, including automatic screenshots. Check the [storage policy](../local-data.md) before sharing a run.

## Where do I change it?

| I want to change… | Start here | Check |
|---|---|---|
| Which elements appear in a snapshot | [Snapshot view](../../src/browser/perception/snapshotView.ts) | [Snapshot tests](../../tests/snapshot_work.test.ts) |
| When a click asks for permission | [Safety gate](../../src/browser/actions/ActionSafetyGate.ts) | [Safety tests](../../tests/safety_unified.test.ts) |
| Which tools a client sees | [Tool profiles](../../src/mcp/toolProfiles.ts) and [rights](../../src/mcp/toolRights.ts) | [Visibility](../../tests/mcp_tool_profiles.test.ts) and [access](../../tests/access_policy.test.ts) |
| How to add a collection strategy | [Built-in recipes](../../src/core/plaza/recipes/) and [runner](../../src/ecosystem/recipes/runner.ts) | [Recipe service](../../tests/recipe_service.test.ts) |
| How a setting survives updates | [Schema](../../src/core/settingsSchema.ts) and [registry](../../src/core/state/registry.ts) | [State gates](../../tests/contract_state_gates.test.ts) |

Next → [Feature reference](features.md) · [Contributing](../../CONTRIBUTING.md)
