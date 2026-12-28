# Design for a standalone desktop browser

[简体中文](desktop-app.zh-CN.md)

> This early design records the goals and constraints at the time. See the [user guide](../README.md) for 0.40.2 features, installation and tools.
>
> **2026-12-27 · 0.40.2** — Waymark ships an Electron shell and can also run profiles in external browsers. The import table describes design goals. Waymark cannot import another browser's password manager or sync saved sign-ins. The [Windows installer](windows-installer.md) is unsigned and does not check an update feed.

## 1. What to ship

The finished product is a Chromium-based desktop browser that users install and run on its own. They should have no need to control a personal Chrome installation with scripts or maintain a separate Node or Python service. We chose Electron for the first open source release. Keep stock Chrome with a sidecar as a reference engine. We may add a Chromium or BrowserOS base later.

### Native browser features

- Windows, tabs, address bar, back and forward navigation, refresh, bookmarks, history and downloads.
- Profile selection, account and task isolation, permission controls, settings and data clearing.
- Built-in takeover for challenges, an agent session panel, action timeline, snapshot evidence and controls for models and settings.
- Windows installation and removal, code signing, automatic updates, rollback and crash recovery.

### Embedded agent runtime

- Run MCP, `BrowserRuntime`, `ChallengeBroker`, `CapabilityRegistry` and `AuditLog` for the lifetime of the app.
- Bind only to a local address or named pipe by default. Keep control ports off the public internet.
- Let the AI and the person share a page with explicit leases for control. Halt automated reads and writes during human takeover.
- Virtualize pointer, keyboard and clipboard state per profile or session by default. Require explicit opt-in for system-wide operation.

## 2. Profiles and identity

Give each profile its own cookies, local storage, IndexedDB, cache, service workers, permissions, password manager, virtual clipboard and audit namespace. Use profiles to separate accounts or tasks. Opening another tab alone provides no isolation.

[Saved sign-ins](protected-login.md) handle password entry.

1. Check the binding between the current origin, profile and credential.
2. Never return passwords, one-time codes, cookies, private keys or complete field values to the model.
3. Record only the profile ID, origin, credential provider version, fill result and time in the audit trail.
4. Reuse a credential only for the exact same origin and profile. A setting controls whether to ask before each use. The default is to proceed without asking.
5. Treat password export, copying and remote sync as separate privileged capabilities. Leave them off by default.

## 3. Importing existing data

| Data | Proposed method | Limits |
|---|---|---|
| Bookmarks | Native browser import or standard HTML | Feasible, with a preview before import |
| History | Let the user choose the source and time range explicitly | Skip by default and keep out of the model |
| Passwords | A native wizard reads an official export the user supplies and writes it to a protected vault | Keep it out of MCP and logs. Users dispose of the source file. Secure erasure on SSDs cannot be guaranteed. |
| Cookies | Native migration under the same Windows user with compatible Chromium versions, or sign in again | Reuse may lose state across versions, computers or apps |
| Local storage and IndexedDB | Migrate only a fully compatible profile | No general promise to copy data for arbitrary sites |
| Service workers and cache | Prefer rebuilding | Copying risks version and origin mismatches |
| Client certificates and private keys | Use the OS certificate store with user authorization | Never copy them into an ordinary profile or expose them to agents |
| BrowserOS neo sign-ins | Prefer an export on the original platform or a fresh sign-in. Use native migration when compatible. | Leave the existing neo profile directory under neo's control |

For any partial failure, report how many items succeeded, which failed and why. Copying files does not establish that the sign-in still works.

## 4. Candidate platforms

### Chromium or BrowserOS fork

A fork comes closest to the intended browser UI, profiles, extensions, password management and Chromium behavior. It also has the highest costs for builds, signing, security patches, upstream merges and release engineering.

### Electron shell

Electron lets us iterate quickly on the shell and packaging and reuse the existing Node runtime. Chrome extensions, password management, profile migration and full browser behavior need additional work. Moving to Chromium later could leave us maintaining two UIs and two data formats.

### Questions before committing

1. Does the first release need full Chrome extension support and native password management?
2. Do the upstream BrowserOS license and buildable source allow reuse? Can we reuse its Windows signing and upgrade process?
3. Can a prototype of at most two weeks demonstrate profiles, the password manager, WebContents/CDP and an installer as well as a window?
4. Do the virtual clipboard, native credential entry, auditing or takeover require engine changes?
5. Can we keep paying for staff and builds to bring in upstream security patches?

Until we answer these questions, build only one app UI. Keep the execution engine, MCP, capability registry and audit model independent of the platform.

## 5. Other product requirements

- Concurrent profiles and accounts, with clear tab ownership.
- Native download management, malicious file detection and confirmation before files leave the machine.
- An extension allowlist, enterprise policies, signatures and supply chain checks.
- Crash recovery, idempotent actions, task resumption and protection against repeated effects.
- Model resource budgets, offline operation and rules for sending data to remote models.
- Tamper-resistant audit records, retention periods, sensitive data scans and deletion.
- Safe refusal when unattended, takeover notifications and timeout rules.
- Accessibility, keyboard operation, multiple languages and high-DPI support.
- Rollback after failed automatic updates, a service commitment for upstream security patches and a policy for data on uninstall.
