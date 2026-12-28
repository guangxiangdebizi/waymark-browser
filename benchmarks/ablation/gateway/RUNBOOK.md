# Company gateway smoke run (review r6 §8 G4) — runbook, not yet run

Nothing in this file has been executed. It says what to run on the gateway machine, in which order, and what to check
before the next step. Stop at the first failed check; a stopped smoke run is a result, not something to retry until it
passes. A model that answers a task wrongly stays in the denominator; it is never re-run to get a pass.

## 0. Before anything is sent

- Gates of review r6 §4 row 1–2 are met; the real-call authorization exists in writing with a spend cap (who, when,
  scope). Record it in the gateway config's `authorization` field. Without it the provider sends nothing.
- The price table used for the run covers the run's calendar: either a new frozen table version with the official
  Chinese public holiday dates of the run year (with their source) and the gateway's reported model names in
  `reported_models`, or the run is scheduled outside 01:00–04:00 and 06:00–10:00 UTC on weekdays. Weekday peak-hour
  requests against the current table (`prices/2026-12-20.json`, empty calendar) are `price_unresolved` by design.
- The usage mapping version is `gateway-usage-map/1` (official DeepSeek paths only). If the probe (step 2) shows
  renamed fields, write mapping v2 in `gateway/normalize.ts`, review it, and put its version and digest in the config.

## 1. Configuration (outside the repository)

Create the config file outside the work tree, e.g. `E:\wm146\secrets\gateway.json` (path is an example):

```json
{
  "schema": "wm-gateway-config/1", "kind": "company-deepseek-chat", "route_id": "<route name>",
  "endpoint_ref": "WM_GATEWAY_URL", "credential_ref": "WM_GATEWAY_KEY", "billing_scope_ref": "<billing scope id>",
  "model": "deepseek-flash", "allowed_reported_models": ["deepseek-flash"], "allowed_paths": ["/chat/completions"],
  "mapping_version": "gateway-usage-map/1", "mapping_sha": "<printed by the command below>",
  "thinking": "disabled", "timeout_ms": 180000, "stream": false, "transport": "https",
  "id_headers": ["x-request-id"],
  "fixed_reference": { "currency": "USD", "input_cache_hit": 0.003, "input_plain": 0.15, "output": 0.6 },
  "spend_cap": { "reference_nano": "<cap in nano USD at the fixed reference>", "reserve_per_request_nano": "<reservation: at least the worst-case quote of the largest request>" },
  "request_bound": { "max_output_tokens": 4096, "billable_output_tokens": null, "overhead_tokens_base": "<route's template + tool rendering>",
                     "overhead_tokens_per_item": "<per message or tool>", "worst_rates": { "currency": "USD", "input": 0.3, "output": 1.2 } },
  "stop_on_unknown_cost": true,
  "spend_ledger": "E:\\wm146\\secrets\\spend-<route name>",
  "authorization": { "by": "<who>", "at": "<date>", "scope": "<what is allowed>" }
}
```

```powershell
npx tsx -e "import('./benchmarks/ablation/gateway/normalize.ts').then(m => console.log(m.mappingSha(m.GATEWAY_MAPPING_V1)))"
$env:WM_GATEWAY_CONFIG = 'E:\wm146\secrets\gateway.json'
# WM_GATEWAY_URL (base URL of the route, https, no query) and WM_GATEWAY_KEY come from the company secret store into
# this PowerShell session only. Never put them in run.json, a command line, a screenshot or a log.
# spend_ledger: an absolute directory outside the work tree. Every process using this route reserves against the same
# files there (review r7 §5 row 2: the cap holds across processes); keep it for the life of the authorization.
```

Review r8 §4.1 (2e): the cap is only a cap if each request is bounded before it is sent.

- `request_bound`: every request carries `max_tokens` (at most `max_output_tokens`); its input is bounded by the UTF-8
  bytes of the request body plus `overhead_tokens_base` and `overhead_tokens_per_item` per message and tool (the
  route's template; ask the gateway owner, do not guess low); with `"thinking": "enabled"` the route must state
  `billable_output_tokens` (reasoning is billed as output and can exceed `max_tokens`), else nothing is sent.
  `worst_rates` are the highest rates the route may bill (DeepSeek peak = 2 × off-peak), at least `fixed_reference`.
  The worst-case quote = input bound × worst input rate + output bound × worst output rate; a request whose quote is
  above `reserve_per_request_nano` is not sent. After the reply, usage above a bound (or a fixed-reference cost above
  the reservation) halts the route.
- Halts (`halt-*.json` in `spend_ledger`): model drift, a bound violated, a route configuration that differs from the
  one sealed in the run, and — with `stop_on_unknown_cost: true`, which the smoke run uses — any reply or send whose
  cost cannot be settled. A halted route sends nothing from any process; the run stops before its next attempt. A halt
  is never cleared automatically: investigate, then authorise a new spend ledger directory (and a new batch).
- Every reservation (`res-*.json`) names the local request id, route, billing scope, the authorization's digest
  (never its text), the price basis digest, the route seal and the quote; every settlement (`set-*.json`) the same
  request and the route's billing event id. Each start re-reads the ledger and refuses a settlement without its
  reservation, for another request, or above its reservation.
- The route is sealed: the first session freezes the route seal (every key above, the authorization by digest) in
  `frozen/run.json`; every send re-reads the configuration and sends nothing when it differs.

## 2. Offline checks on that machine, then the field probe

```powershell
npx tsc -p benchmarks/ablation/tsconfig.json
npx tsx --test benchmarks/ablation/test/ablation_gateway.test.ts benchmarks/ablation/test/ablation_r8_gateway.test.ts   # stub matrix, zero-send cases, sentinels, cost columns, bounds, halts, settlement
npx tsx benchmarks/ablation/gateway/probe.ts --config-env WM_GATEWAY_CONFIG --out E:\wm146\probe-<date>
# exits non-zero unless both probe requests succeeded; it stops at the first failure (the repeat is not sent)
```

The probe sends one fixed-prefix request and the same request again (2 requests, no tools, not a task cell). Check in
`probe-summary.json` and `usage_map.jsonl`:

- both replies 200; `model_reported` is in `allowed_reported_models` (else: stop, freeze a table that names it);
- every official usage path is `passthrough` (or `renamed` under a reviewed mapping v2); none is `contradictory`;
  `prompt_cache_hit_tokens`/`prompt_cache_miss_tokens` present (cached_tokens alone is not priced until proven);
- the ids the route returns (`x-request-id` or whatever `id_headers` lists) are present and differ between the two;
- the repeat may or may not hit the cache: a miss is a result, not a missing field.

## 3. Smoke batch: 6 cells, not 6 requests

Stage A — one cell: the isolated read-only order task, arm L0.

```powershell
# plan-a.json: {"study":"gw-smoke","release":"fixture-1","benchmark":"fixture","tasks":[{"id":"order-lookup"}],"arms":["L0"],"reps":1,"models":["flash"],"seed":"gw-smoke-a"}
# run.json:    {"executor":"browser","adapter":"fixture","prices":"<frozen table>","max_attempts_per_cell":1,
#               "providers":{"flash":{"kind":"gateway","model":"deepseek-flash","config_env":"WM_GATEWAY_CONFIG"}},
#               "isolation":{"launcher":"container","image":"<name@sha256:...>","user":"10001:10001","code_root":"/opt/wm",
#                            "context":"desktop-linux","seccomp":"<abs host path of the Chromium seccomp profile>"}}
#   (review r8 §6.5: the bare example without a container launcher must not be sent; the container launcher is
#    selected here and checked by isolation/acceptance.ts --mode docker first)
npx tsx benchmarks/ablation/run.ts plan --out E:\wm146\smoke-a --config plan-a.json
npx tsx benchmarks/ablation/run.ts run --run E:\wm146\smoke-a --config run.json
npx tsx benchmarks/ablation/run.ts verify-ledger --run E:\wm146\smoke-a --publishable
npx tsx benchmarks/ablation/run.ts summarize --run E:\wm146\smoke-a --require-formal   # exits 1 when diagnostic
```

Check: the tool call went out and its result came back with the same id; `done` carried a complete answer; the
verifier's business verdict matches the order in the store; every `completed` row is `priced` with `usage_notes: []`;
response ids unique; every completed row names its `billing_event_id` (the first `id_headers` entry) and the ids differ; one usage-map row per completed row in `shards/w0/gateway/usage_map.jsonl` (join `response_sha256` = `body_sha256`; the file is sealed with the shard).

Stage B — the other five cells with the same frozen configuration (same run.json, price table, mapping, protocol,
source digest). A plan crosses all its tasks with all its arms, so this is two plans: B1 = contact-edit and
form-onboarding × L0, L2 (4 cells), B2 = order-lookup × L2 (1 cell). Run, verify and summarize each like stage A.

```powershell
# plan-b1.json: {"study":"gw-smoke","release":"fixture-1","benchmark":"fixture","tasks":[{"id":"contact-edit"},{"id":"form-onboarding"}],"arms":["L0","L2"],"reps":1,"models":["flash"],"seed":"gw-smoke-b1"}
# plan-b2.json: {"study":"gw-smoke","release":"fixture-1","benchmark":"fixture","tasks":[{"id":"order-lookup"}],"arms":["L2"],"reps":1,"models":["flash"],"seed":"gw-smoke-b2"}
```

Report A and B together as one smoke batch of 6 cells only if their manifests' invariant fields are equal
(`frozen/run.json` invariant: protocol, source digest, models, price table, settings). If the reported model, the
mapping or the pricing route drifts between them: seal the old batch, start a new one, never swap a single cell.

## 4. What to report (numerators and denominators, normal / error / retry apart)

- sent; replied; usage valid; priceable; allocated to a cell; reconciled with a billing event — per category;
- `gateway/reconcile.ts` columns: gateway usage, fixed reference (off-peak), official time-of-day reference, company
  settlement (only when every request has exactly one settled billing event and every event one request; otherwise
  empty with the reasons). Different currencies are never subtracted without a conversion source.
- Interaction passes: every cell traces back end to end, the server end state and the answer verify.
- Metering passes: additionally every billing event belongs to one cell, none pending, the independent recount agrees.
- Payment passes: additionally the settlement closes. Passing the smoke run says nothing about any effect size.

## Stop conditions

Automatic (2e, review r8 §5 row 2): a route halt (above) stops every process of the route before its next request
and the run before its next attempt; `run`/`resume` exit non-zero; `summarize --require-formal` exits non-zero on a
diagnostic result; the probe exits non-zero. By hand, in addition:

Any `price_unresolved`, `usage_invalid`, `usage_incomplete`, `conflict` or `attribution_pending` row; a reported model
outside the list; a `contradictory` or unexpected `renamed` field; a redirect; a spend-cap refusal; a sentinel or body
text found in a ledger, log or table.
