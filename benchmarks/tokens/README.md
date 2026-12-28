# Waymark Token-Saving Ablation Benchmark

> These historical estimates divide the number of characters in tool replies by four. No model ran. For experiments with a model, see the [ablation harness](../ablation/README.md).

Reproduce: `npm run bench:tokens`

| Tier | Calls | Response Chars | Est. Tokens | Reduction vs L0 | `data-agent-ref` Mutations | Duration |
|---|---:|---:|---:|---:|---:|---:|
| L0_naive_full | 16 | 45736 | 11434 | 0% | 44 | 32548ms |
| L1_incremental_delta | 16 | 42043 | 10511 | 8.1% | 44 | 28243ms |
| L2_zero_dom_batch_expect | 2 | 1254 | 314 | 97.3% | 0 | 19904ms |
| L3_induced_script_replay | 2 | 384 | 96 | 99.2% | 0 | 23190ms |

Every tier does the same two tasks: open an applicant, enter the reviewer, tick the box, preview and approve. The server's record of what it was sent decides whether a tier did them. L3 also opens the address itself; the others are given the open page. Its script is made by `synthesize` from 3 other applicants with other reviewers and has 5 steps and the inputs `applicants` and `reviewer`. Having it costs 1338 characters once (1130 for `synthesize`, 208 for its validation run), and a run that leaves the way hands the remaining steps back to the model.

## Tool schemas

What `tools/list` answers for each [tool profile](../../docs/tool-profiles.md); a client loads it before the first call, and most send it to the model on every turn. Without a browser: `npm run bench:tokens -- --schemas`

| Profile | Tools | Chars | Est. Tokens | Reduction vs full |
|---|---:|---:|---:|---:|
| `core` | 14 | 14954 | 3739 | 71.8% |
| `extended` | 26 | 23891 | 5973 | 54.9% |
| `full` | 39 | 52983 | 13246 | 0% |
