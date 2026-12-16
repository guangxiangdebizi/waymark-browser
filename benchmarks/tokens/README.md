# Waymark Token-Saving Ablation Benchmark

Reproduce: `npm run bench:tokens`

| Tier | Calls | Response Chars | Est. Tokens | Reduction vs L0 | `data-agent-ref` Mutations | Duration |
|---|---:|---:|---:|---:|---:|---:|
| L0_naive_full | 16 | 40501 | 10126 | 0% | 22 | 22696ms |
| L1_incremental_delta | 16 | 21896 | 5474 | 45.9% | 22 | 17938ms |
| L2_zero_dom_batch_expect | 2 | 824 | 206 | 98% | 0 | 10318ms |
| L3_distilled_script_replay | 2 | 874 | 219 | 97.8% | 0 | 11087ms |
