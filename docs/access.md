# Who may use the local control plane

Waymark listens on `127.0.0.1` only. That keeps other computers out, but every program on this computer, and every page in a browser on it, can reach the port. This page covers what Waymark refuses, and how to limit the rest with tokens.

## Web pages are always refused

A request that only a web page can make gets 403, with or without tokens, and nothing turns this off:

- an `Origin` that is not Waymark's own, on every path including `/health`, and WebSocket handshakes;
- `Sec-Fetch-Site: cross-site` or `same-site` (images, frames, scripts, pages of another local port). Following a link to a console page still works;
- a `Host` other than the address Waymark listens on, which is what a site sees that points its own name at `127.0.0.1` (DNS rebinding). Only the health probes also accept the name `localhost`.

In tabs that run in the Waymark window (Electron), such requests are stopped before they connect: a page cannot even find out that the port answers. This covers the control port and the other ports Waymark listens on or gives its browsers (proxy bridges, pool, DevTools), for frames, workers, WebSockets and redirects too. Tabs in a Chrome, Edge, Chromium or Firefox that Waymark starts have no such filter: there the server's refusal is the protection, and a page may still learn from the timing that something listens.

To close every other loopback port to pages from elsewhere as well, in the settings file (restart needed; Electron tabs only):

```json
{ "network": { "blockLoopback": true, "allowLoopbackPorts": [3000] } }
```

Pages of this computer keep reaching it, so a dev server and its API work. `allowLoopbackPorts` cannot open a port of Waymark's own.

## Two modes

| `access.mode` | A program without a token |
|---|---|
| `legacy-loopback` (default) | has full access, as in every version before |
| `token` | gets 401 `TOKEN_REQUIRED` everywhere but `/health`, `/healthz` and `/readyz` |

The default stays as it was, for new installations too: MCP clients are registered with an address and would be locked out. Switch it on with one command; it takes effect at once and is kept in the settings file.

```bash
waymark tokens enable     # and `waymark tokens disable` to go back
```

`WAYMARK_ACCESS_MODE=token`, or `"access": {"mode": "token"}` in a configuration file, does the same from the start; the variable wins over the files. A misspelt mode stops the start.

What goes on working by itself: the `waymark` command line, the Python SDK, `waymark mcp` (the stdio bridge) and the desktop window. They read the token of this Waymark from `~/.waymark/access/<port>.token` (`WAYMARK_HOME` moves it), a file only your user can read.

What needs a change: MCP clients registered with the address `http://127.0.0.1:9510/mcp`. Press Connect in the console again, which registers `waymark mcp` in its place, or do it by hand:

```bash
claude mcp add --scope user waymark -- waymark mcp --url http://127.0.0.1:9510/mcp --profile extended
codex mcp add waymark -- waymark mcp --url http://127.0.0.1:9510/mcp --profile extended
```

`--profile extended` loads fewer tools ([tool profiles](tool-profiles.md)); leave it out for all of them. That is about what a client loads; what a token may do is decided here.

A client that has to use HTTP sends `Authorization: Bearer <token>` with a token of its own.

In token mode the console opens only in the Waymark window. An ordinary browser gets a 401 page, because cookies are shared by every port of a computer and could not carry the sign-in safely. A server without a window therefore opens no home tab in this mode.

## Tokens with limits

```bash
waymark tokens create --scopes read,act --profiles work --ttl 7d --name nightly
waymark tokens                 # ids, scopes, profiles, last use; never the tokens
waymark tokens revoke 4f0c1d2e3a
```

The token (`wmk_…`) is shown once; Waymark keeps its SHA-256. Give it to the command line or the SDK as `WAYMARK_TOKEN`, or as `WaymarkClient(token=...)`. Tokens also work, with their limits, while none is required.

| Scope | Allows |
|---|---|
| `read` | pages, tabs, downloads, sign-in state, the ledger |
| `act` | opening, navigating, input, uploads, schedules, asking a person for help |
| `cookies` | exporting and importing cookies |
| `evaluate` | running JavaScript in a page, and leasing a profile to a [DevTools program](external-programs.md) |
| `profiles` | configuring, parking and retiring profiles |
| `admin` | everything, settings and tokens included; cannot be limited to profiles |

`--profiles` limits a token to those profiles. Tabs, downloads, challenges, schedules, runs of automations and ledger entries of other profiles are left out of its lists, and naming one of them directly fails. A schedule that runs a workflow module can use every profile, so such a token does not see it, and making, changing or running one takes `admin`. A script a person has added as an [automation](mounting.md) gets no more rights than the token that starts it; by the clock it runs with those of the person, so such a token cannot schedule one. What belongs to no single profile (tasks, statistics, scripts and skills, cookies of other browsers on this computer) is closed to such a token.

| Answer | Meaning |
|---|---|
| 401 `TOKEN_REQUIRED` | no token, and this Waymark requires one |
| 401 `TOKEN_INVALID` | not a token of this Waymark |
| 401 `TOKEN_REVOKED`, `TOKEN_EXPIRED` | it was one; open MCP sessions and event streams have ended |
| 403 `ACCESS_DENIED` | the token lacks the scope (`requiredScope`) or the profile (`profile`). An MCP tool answers with an error result holding the same code and `"status": 403` |

Refusals are in the ledger as `access.denied`, with the token's id. A page or program that repeats a refused HTTP request gets one entry a minute with the number of repeats. The command line exits with 4 for all of these codes.

## Is this my Waymark?

A token should not go to whatever program happens to hold the port. `GET /health?challenge=<16 to 128 of A-Z a-z 0-9 _ ->` answers with `proof`:

```
HMAC-SHA256( key = SHA-256(token), "waymark-health-v1\n" + host:port + "\n" + challenge )   in hex
```

`&token=<id>` asks for the proof of a token you made; without it, of the master token. The address is part of the proof, so a program on another port cannot pass on the answer of the real one. The command line, the SDK and the bridge check this before they send a token.

## Limits

- Tokens tell programs apart, not users of an account: a program that runs as you can read the files you can, the master token included. For real separation run it as another user or in a container and give it a token.
- A new HTTP route or MCP tool is closed to limited tokens until it is entered in `src/core/auth/routePolicy.ts` or `toolPolicy.ts`; a test fails while it is missing.
