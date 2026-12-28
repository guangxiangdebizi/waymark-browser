# Decision review of the AI browser platform

[简体中文](design-review.zh-CN.md)

> This early design records the goals and constraints at the time. See the [user guide](../README.md) for 0.40.2 features, installation and tools.
>
> **2026-12-27 · 0.40.2** — The Electron app now ships. Local providers also handle some sliders, ordered clicks and animated images. See [challenge handling](architecture.md#4-challenge-state-machine) for the limits and [migration options](neo-compatibility.md) for neo scripts.

Review date **2026-11-11**

## Proposal

Build an AI browser on existing Chromium with a local execution service, replaceable capability providers and an MCP compatibility layer. Eventually replace BrowserOS neo. For challenges, try `ddddocr`, then AI recovery, then human takeover. Keep an action ledger throughout.

## Stage 1 — Independent objections

Two independent red teams conducted read-only reviews. One examined the challenge state machine and implementation costs. The other examined security and product scope. We kept only objections that explained a mechanism, indicated the scale of the problem, could be disproved and suggested a concrete action.

### Critical issues

1. **“Image challenges” is too broad.** OCR covers only some text images. Ordered clicks, sliders and rotation each need detection, localization and action adapters. Register only a general text image provider for the first release. Send the rest to AI recovery and make no claim of universal recognition.
2. **Detection, classification and recognition are separate problems.** `ddddocr` cannot discover a challenge or locate its iframe. Separate detection, routing, providers and recovery state in `ChallengeBroker`. Measure false positives and false negatives separately at acceptance.
3. **The page can disappear before the task succeeds.** A page can fake a success message. An OCR submission can time out or have an unknown result. Call the state `resolved_unverified` and verify the task outcome afterwards. Add an authoritative result signal in the full version.
4. **Resuming can repeat a non-idempotent action.** A URL alone cannot restore a task. Record the last successful action and origin now. Require fresh confirmation before resuming a post, payment or deletion. Add idempotency keys and page generations in the full version.
5. **Human takeover can outlast an MCP call.** A person may need minutes. Use challenge job IDs, status polling and console buttons so the MCP call can return promptly.
6. **Persistent sign-ins amplify prompt injection.** A malicious page could use privileged capabilities to affect other accounts in the same profile. Use a separate profile now. Isolate by account or task in the full version and keep privileged capabilities closed by default.

### Major issues

- OCR confidence needs calibration before it can represent accuracy. Make no accuracy promise in the first release. Try once and check the result.
- Limit attempts per challenge, account, site and time window. Only per-instance OCR and AI budgets exist so far. The rest remains open.
- OCR images and model dependencies introduce parsing, resource and supply chain risks. We have a separate process, byte limits and timeouts. We still need a low-privilege sandbox without network access, model hashes and an SBOM.
- OCR text may carry injected instructions. Keep answers out of model replies and ordinary audit records.
- A fake challenge could trick the person taking over. Display the real origin and pause automation throughout takeover.
- A complete neo `run` SDK and compatibility for tabs, files and screenshots require work beyond the browser executor. Success with individual tools cannot establish migration readiness.
- Replaceable models increase exposure unless we restrict inputs, outputs and network access. Each provider must declare its version, data egress and runtime.

### Worst case

In a persistent signed-in session, a malicious page fakes a challenge or a successful result. It tricks the AI or user into verifying an identity, then uses an old checkpoint to repeat a risky action. A simultaneous leak through screenshots, OCR text or the audit trail could affect several accounts.

### Objections we rejected

- **All OCR will fail.** An authorized text challenge sample can disprove this absolute claim.
- **Local OCR must leak data remotely.** Local processing, logging and model context have distinct risks. There was no evidence of transmission.
- **Any human takeover means failure.** Acceptability depends on how often it happens and the service level the task requires.
- **A single broker must become a god object.** Modules can divide responsibilities. The name alone tells us little.
- **General circumvention of third-party risk controls.** We had already removed this goal from scope, so the objection addressed an obsolete proposal.

### When to reverse course

Stop automatic challenge handling and fall back to detection, AI and human help if any of these occurs.

1. OCR causes an account lockout or a duplicate irreversible submission in authorized testing.
2. Any of 100 interruption and recovery tests repeats a post, payment, deletion or similar effect.
3. Automation can still read a sensitive page or the clipboard during takeover.
4. People take over more than 50% of target workflows, or OCR and AI together save less than 20% of hands-on time.
5. An unauthorized remote capability can send pages, screenshots, cookies or files without an audit record.
6. Side-by-side runs of frequent neo tasks show consistently lower success for the new executor and compatibility costs exceed the value of a standalone product.

## Stage 2 — The case for proceeding

This stage considers only the supporting evidence and minimum assumptions.

1. **The existing infrastructure can test the main idea.** Chromium and CDP handle real input and page control. The MCP SDK provides a standard client connection. `ddddocr` runs locally. Engine maintenance can wait.
2. **Moving low-level work into the browser reduces model output.** The agent supplies a semantic action and a reference. The local executor handles paths, clipboard operations, challenge retries and waits.
3. **The code already has replaceable components.** OCR, pointer and clipboard providers share a `CapabilityRegistry`. Adding models leaves the main challenge state machine intact.
4. **Execution produces the evidence.** The same action path generates the snapshot ID and SHA-256, capability versions, page state before and after, and result.
5. **The fallback sequence limits interruptions.** The AI can continue after OCR fails. People step in when the budget runs out or verification involves sensitive identity information.
6. **A small end-to-end trial worked.** Real Chrome and an MCP client completed tests of semantic actions, clipboard operations, snapshot provenance and the entire fallback state machine.

This depends on CDP covering frequent workflows, persistent profiles supporting task isolation, challenge handling saving enough to justify adapter maintenance, auditing covering all execution paths and policy always constraining model capabilities.

## Stage 3 — Comparison and conclusion

### Alternatives

- **Fork Chromium immediately.** This gives the most control and the highest build, signing, patching and upgrade costs. No measured requirement yet justifies that expense.
- **Build only an MCP proxy.** This is quickest to implement but leaves out model routing, challenge recovery and local action planning.
- **Use existing Chromium, a sidecar and a capability registry.** This tests the main idea fastest and leaves room for extensions or engine changes later. It currently has a clear advantage.

### Decision

**Proceed conditionally. The review favors the proposal over an immediate fork by roughly 70:30.** The reasons are the tested end-to-end path, replaceable components and the ability to defer engine maintenance. Neither market forecasts nor a general CAPTCHA success rate informed the estimate.

Keep the stopping criteria explicit. Continue P0 and P1 without starting a Chromium fork. Avoid claiming complete neo compatibility or production coverage of all challenge types through general OCR.

### Largest unknown

**Can untrusted pages, persistent sign-ins, privileged capabilities and automatic recovery together cause cross-account effects that the tests miss?** This matters more than OCR accuracy. Test account isolation, inject failures and cover combinations of real user roles. An architecture document alone cannot settle the question.

### Strength of evidence

- Real Chrome, MCP, actions, clipboard and fallback states passed a local end-to-end recheck.
- The official project description and local checks support the general capabilities of `ddddocr`. Accuracy on target sites remains unverified.
- Coverage of every challenge type, production security and full neo replacement remain unverified.
- The red teams gave rough engineering cost estimates. These are neither quotes nor schedule commitments.

## Additional decision to use Electron for the first open source release

### Stage 1 — Review findings

The independent reviewers found that a stock Chrome prototype cannot prove we can ship a standalone app. Electron supports only some Chrome extension behavior. Embedded CDP and MCP must enforce capability policy. Copying a whole profile cannot guarantee migration of passwords or live sessions. Installation, signing, updates and security patches all count toward first-release platform costs. Keep each issue as an acceptance check.

### Stage 2 — Supporting evidence

Electron offers the quickest way to reuse the Node execution engine, MCP, registry and audit model. It supplies independent windows, WebContentsView, profiles and packaging tools. Real Electron end-to-end tests demonstrated web tabs, semantic actions, the virtual clipboard and snapshot provenance in a working window. Keep the stock Chrome reference adapter to continue testing platform independence.

### Stage 3 — Decision

At the user's explicit request, **proceed conditionally with Electron for the first open source release**. Build one app UI. Make no promise of full Chrome compatibility for passwords or extensions. Any later Chromium or BrowserOS base must reuse MCP, the capability protocol, the challenge state machine and the audit format.

Stop expanding Electron support, retain the execution engine and switch platforms if core workflows fail, profile data cannot reliably migrate to a common format, essential features require unauthenticated CDP access, native password management or other key features force two irreversible implementations, or installation, update and security patch costs exceed the ongoing budget.
