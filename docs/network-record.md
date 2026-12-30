# The network record

The ledger says what Waymark did. The network record says what sites received from the browser and what they answered:
every request of every tab, frame and worker, on this computer only. It answers three questions that nothing else can
answer afterwards:

- **Why was I refused?** The body of every answer of 400 and more is kept, with its headers and time.
- **What did the site learn about this browser?** Who got which data, and which values of this device were in it.
- **What did the page load?** On request, the JSON a page loads is kept, so that one visit can be parsed as often as you like.

## What is in it

| Kept | By default |
|---|---|
| Address, method, status, time, size, remote address, protocol, the script that sent it, tab, visit, profile, task | every request |
| Request and response headers, cookies by name only | documents, XHR and fetch, beacons, WebSockets, and everything refused |
| What the page sent: XHR, fetch, beacon and form bodies, WebSocket messages | yes, up to `maxBodyKb`; what a page gzipped is stored unpacked |
| The body of an answer | refused ones (400 and more); others only under a [keep rule](#keep-what-a-page-loads) |
| The device a visit was shown (User-Agent, graphics card, screen, time zone, exit address) | every visit |
| What scripts read from the browser | only when turned on, and only in an anonymous profile |

It listens to the DevTools events that Waymark's proxy carries anyway. Nothing is put into the page, `Runtime.enable` stays
off, and no session is added to a tab. What a page sends as it is left (`pagehide`, `visibilitychange`) is not in those
events, so when Waymark closes a tab the browser announces its last requests to Waymark, which lets them go at once.

A request is in the record half a second after its answer began, also when the browser never says how it ended: Chrome does not
for an answer that the page never reads and that may not be stored (`no-store`), which is how a page sends something quietly.
Such a row says `unfinished`, as does a stream that is still running; its end, if it comes, completes the row. `unanswered` is a
request that had no answer when its page was left or its tab was closed.

Not in it:

- What a page sends while it goes to another address, such as the last beacon of an analytics script. Chrome tells nobody, and
  asking for it slows every navigation. It is recorded for a tab that closes, and with [reads](#what-scripts-read) turned on.
- What a tab sends when the person closes it in the desktop window, or when it closes itself.
- Anything in Firefox and Camoufox, which have no DevTools events. `waymark requests --profile` says so.
- What a site encrypted: the size and the receiver are recorded, the content cannot be read.
- What a server sees below HTTP: the TLS and HTTP/2 fingerprint, the reputation of the exit address.

## Secrets

Masking happens before anything is written, by two rules:

1. **By name.** `Cookie`, `Set-Cookie`, `Authorization`, and fields of addresses, headers, JSON, forms and multipart bodies whose
   name says that they hold a secret (`password`, `apiKey`, `session_id`, `token`, …). Names are read as words: `author` is not `auth`.
2. **By value.** What was used as a secret is masked wherever it turns up again, under any name, also URL-encoded, in base64 or
   inside gzip: cookie values, credentials in headers, what was typed into a password field through Waymark, and the token of a
   one-time link, in its path or after its `#`. A link counts as one when its address is about signing in (`login`, `magic`,
   `reset`, `invite`, …) or when the token is a signed one (a JWT). The id of a post looks just as random and stays.

A masked value reads `***32#9f2c`: its length, and a fingerprint that is only good for comparing values of the same run. In an
answer `code` is not masked, because it says what went wrong. Names of cookies stay.

Everything else a page sends is in the record as it was, including text you type into a site. It is as private as the browser
profile itself; it is never uploaded. To turn it off, set `netlog.enabled` to `false`.

## In the console

The page of a task (**Runs**, then a task) shows at each step how many requests it set off, and how many of them were refused.
Press that, on a phone as well, and each stands there with its method, status and address, and with the fields that were sent:
their names, what kind of thing is in them, whether they are empty, and the value as it is in the record, masked where it is a
secret. The first request that was refused is marked and shows what the site answered.

What the page did of itself at the same moment stands apart, with the reason: it had begun before the step, reports in the
background, comes from a worker, is asked for again and again in even steps, or was sent by a script of another site to that site.
For everything else nothing speaks against the step. That a request came after it is all the record can tell, so it says
nowhere that a field was the cause of a refusal. Pictures, scripts and styles are only counted.

**Copy a report without values** takes addresses, field names, kinds and results. Parts of an address or a name that look like the
number or name of one thing are left out. Nothing more is recorded for any of this.

## Look something up

```bash
waymark requests --refused                         # what was refused, newest first
waymark requests --page 3 --address /api/          # requests of tab 3 whose address has /api/ in it
waymark requests --action <traceId>                # what this click set off
waymark requests show <id>                         # headers, what was sent, what a refused request said
waymark requests site example.com                  # who got which data, and which values of this device
waymark requests site --visit <a> --compare <b>    # what two visits differ in
waymark requests export --visit <id>               # a HAR 1.2 file
```

Agents use the tool `audit` with the actions `requests`, `request`, `site`, `keep` and `har`; `discover` finds it. A
connection with `?profile=full` has the older form of that tool and uses the command line. A token sees the profiles it may see.

Where **AIs may only use their own tabs** is on (`forbidCrossTask`), an agent reads the requests of its own tabs. Beside them,
`hidden` says how many more there are and why it does not get them. This goes by the task it works in, so an agent that also uses
the command line gives both the same job name: `?job=NAME` in the MCP address and `waymark --job NAME`. The person at this
computer reads everything, in the console and with `waymark requests`; a program that does not say it is an agent counts as
theirs. An access token gets nothing over HTTP then, over MCP the requests of its own task, and no word of the rest.

## Keep what a page loads

```bash
waymark requests keep "*.example.com" --profile anon --days 30
```

From then on the JSON answers that pages of the profile load from these hosts are kept, with no further request to the site.
Read them later, whole or one field at a time:

```bash
waymark requests --profile anon --address /api/items
waymark requests show <id> --path data.items.*.title
```

- `--types json,html` keeps other kinds. `--page 3` limits the rule to one tab; its site is then the default. `--days 0` ends it.
- One answer may have 8 MB, the answers of one visit 64 MB together. What is left out is listed with the reason.
- Addresses of sign-ins and payments are never kept, whatever they answer.
- A profile that is not anonymous may be signed in to something, so its answers are kept only if the owner names it in
  `netlog.keepSignedIn`. An agent cannot do that.
- The ledger says that answers were kept, how many and how large (`network.keep`, `network.kept`), never what was in them.

## What scripts read

```bash
waymark requests keep --profile anon --reads on
```

The next documents note which properties their scripts read (canvas, WebGL, WebGPU, fonts, audio, navigator, screen and the
input they listen to), how often and by which script. `waymark requests site` shows them. Beacons of a page on its way to
another address are recorded as well. The hooks run in the page and a
script can notice them, so Waymark refuses this for every profile that is not anonymous.

## Settings

In the settings file, under `netlog`:

| Setting | Default | |
|---|---|---|
| `enabled` | `true` | Takes effect for browsers started afterwards |
| `retentionDays` | `14` | |
| `maxMb` | `512` | The oldest go first |
| `maxBodyKb` | `256` | Longer bodies are cut and marked |
| `keepSignedIn` | `[]` | Profiles whose answers may be kept although they are signed in |

`audit.redactUrls: false` leaves the names in addresses unmasked, as it does in the ledger; known values stay masked.

## Files

`netlog/` in the audit folder, one folder per day. A segment is a file of JSON lines (`.jsonl`, later `.jsonl.gz`) and a pack
of gzipped bodies beside it. The first line has the number of the form; a release that does not know it leaves the file alone.
`keep.json` holds the keep rules, `exports/` the HAR files.
