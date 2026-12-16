# Return a login takeover from the originating chat

This opt-in desktop API is for a trusted chat backend, not an MCP tool. Use the in-process Electron desktop. Without `WAYMARK_HANDBACK_PUBLIC_KEY` no host routes are mounted. Set it at launch to the chat host's Ed25519 **public** key (base64-encoded DER SubjectPublicKeyInfo). Keep the signing key on the authenticated host, outside Waymark, the browser, chat, model and agent-accessible processes. Use a private authenticated channel to reach Waymark's loopback service; do not expose it on the network.

The host must create a new login request through this contract. Existing MCP requests, approvals and challenges cannot be upgraded. The host owns identity checks and chat integration. Do not sign arbitrary model-generated payloads. Never infer consent from a page, assistant output, quoted text, ambiguous reply or mere timeout.

## Wire format

1. Read the random process `instance` from `GET /api/host-login`. Pin it for the lifetime of the request. A restart invalidates outstanding messages.
2. For each operation, UTF-8 encode its JSON claim and encode those bytes as unpadded base64url `payload`. Ed25519-sign the ASCII string `waymark.host-login.v1.` followed by the exact payload. Send JSON `{payload, signature}` to `POST /api/host-login`; the signature is unpadded base64url. Browser requests are refused. Every claim contains these fields:
   - `instance`, authenticated `owner` and `conversation`, native `task` ID, numeric `page`, a fresh UUIDv4 `flow`, `issuedAt` (Unix milliseconds), `op`.
   - Owner and conversation are stable, opaque, domain-separated 64-character lowercase hex identifiers computed by the host. Do not send raw personal data. Derive all bindings from the trusted task and conversation registry, not from a message or URL.
   - Keep the binding and flow unchanged on retries. Re-sign fresh timestamps on reconnect (60-second age limit, 5-second future skew). Do not re-sign stale owner actions. Unknown fields are rejected.
3. Responses contain `request` (server-generated help ID), `status`, `expiresAt`, `expired` and `ready`. Non-open claims require this same `request`. Only the trusted host receives the receipt used below. Invalid proof or schema returns 403; a binding or state conflict returns 409.

| op | Additional claim fields | Host behavior |
| --- | --- | --- |
| `open` | None | Pin the actual task-owned page. Register a chat action scoped to this flow. Pass only the help ID to the normal `await_human_help` waiter. |
| `status` | `request` | Reconcile the chat UI after reconnect and when the desktop completes. Remove the prompt on a terminal state. |
| `return` | `request`, `intent: "owner-explicit-handback"`, `event` (opaque 64-character lowercase hex owner message/action ID) | Only for a current owner action in this conversation tied to one specific prompt. If several prompts match, require a selection. A return must arrive within ten minutes of creation. |
| `verify` | `request`, `receipt`, `read: "fresh"`, `signedIn: true`, `account: "expected"` | Only after independently verifying the live page and expected identity below. |

## Handback and verification are different transitions

Chat handback and the native Waymark panel/notification Done action use the same terminal transition. Cancellation stays final. Repeated deliveries do not wake waiters twice. Unsigned HTTP resolve/cancel is unavailable for host-bound requests. The native panel remains available when a remote request expires. The host must use an idempotent dispatch key (instance, flow, request) when resuming a job, including after reconnect.

A resolved login wakes the waiter with `accountCheck: "required"`. It clears the human prompt but holds ordinary automation writes on that tab. Read the page again and check the expected account **in this exact tab and storage context**, without stale cached results. If the QR expired, the site is not signed in, a different identity is signed in or evidence is inconclusive, never attest success. Keep the task stopped or retry the user's sign-in manually and check again. A fresh signed verify statement must include the receipt returned after resolution. Resume only once when `ready: true`. The host is responsible for the truth of that statement: Waymark cannot authenticate a third-party account from a chat reply. The tab guard is not a sandbox for the host, other tabs, or a process with local shell access.

See `tests/host_login_e2e.ts` for a self-contained synthetic host with ephemeral keys. Run `npm run build`, then `node --import tsx tests/host_login_e2e.ts`. Additional expiry and default-off cases: `node --import tsx --test tests/host_login.test.ts`.
