# Memory benchmark: 1d37e14

| Phase | Working set MiB | Private MiB | Processes by type | Main RSS / heap / external MiB | WebContents | Tasks / tab owners / refs / hashes |
|---|---:|---:|---|---:|---:|---:|
| idle | 549.1 | 302.6 | 5 (Browser: 1, GPU: 1, Tab: 3) | 172.2 / 47.5 / 5.2 | 3 | 0 / 1 / 0 / 0 |
| 40-open | 5609.5 | 2288.6 | 45 (Browser: 1, GPU: 1, Tab: 43) | 263.8 / 67.9 / 10.6 | 43 | 2 / 41 / 0 / 0 |
| 40-operated | 5702.7 | 2370.0 | 45 (Browser: 1, GPU: 1, Tab: 43) | 232.9 / 54.2 / 6.7 | 43 | 2 / 41 / 40 / 40 |
| 40-disconnected | 5704.6 | 2371.8 | 45 (Browser: 1, GPU: 1, Tab: 43) | 233.1 / 54.3 / 6.7 | 43 | 2 / 41 / 40 / 40 |
| 40-disconnected+60s | 5489.5 | 2231.7 | 45 (Browser: 1, GPU: 1, Tab: 43) | 209.9 / 47.3 / 4.7 | 43 | 2 / 41 / 40 / 40 |
| 40-finished | 874.9 | 626.5 | 5 (Browser: 1, GPU: 1, Tab: 3) | 215.4 / 55.5 / 9.1 | 3 | 0 / 1 / 0 / 0 |
| 40-finished+60s | 672.5 | 433.8 | 5 (Browser: 1, GPU: 1, Tab: 3) | 206.3 / 57.1 / 9.3 | 3 | 0 / 1 / 0 / 0 |
| 10-operated | 2021.1 | 1002.1 | 15 (Browser: 1, GPU: 1, Tab: 13) | 203.6 / 45.4 / 6.1 | 13 | 1 / 11 / 10 / 10 |
| 10-finished | 759.3 | 524.4 | 5 (Browser: 1, GPU: 1, Tab: 3) | 196.8 / 48.0 / 7.5 | 3 | 0 / 1 / 0 / 0 |
| leak-1-live | 1977.0 | 962.5 | 15 (Browser: 1, GPU: 1, Tab: 13) | 204.6 / 49.9 / 6.3 | 13 | 1 / 11 / 10 / 10 |
| leak-1-finished | 756.6 | 529.2 | 5 (Browser: 1, GPU: 1, Tab: 3) | 195.2 / 46.9 / 5.6 | 3 | 0 / 1 / 0 / 0 |
| leak-2-live | 1983.2 | 975.4 | 15 (Browser: 1, GPU: 1, Tab: 13) | 212.7 / 46.3 / 5.3 | 13 | 1 / 11 / 10 / 10 |
| leak-2-finished | 721.8 | 500.6 | 5 (Browser: 1, GPU: 1, Tab: 3) | 211.5 / 48.9 / 6.7 | 3 | 0 / 1 / 0 / 0 |
| leak-3-live | 1980.5 | 981.1 | 15 (Browser: 1, GPU: 1, Tab: 13) | 218.2 / 52.3 / 7.3 | 13 | 1 / 11 / 10 / 10 |
| leak-3-finished | 774.0 | 560.5 | 5 (Browser: 1, GPU: 1, Tab: 3) | 214.3 / 54.9 / 8.7 | 3 | 0 / 1 / 0 / 0 |
| leak-4-live | 1998.4 | 999.0 | 15 (Browser: 1, GPU: 1, Tab: 13) | 215.7 / 55.2 / 9.2 | 13 | 1 / 11 / 10 / 10 |
| leak-4-finished | 773.7 | 562.9 | 5 (Browser: 1, GPU: 1, Tab: 3) | 210.1 / 57.7 / 10.6 | 3 | 0 / 1 / 0 / 0 |
| leak-5-live | 1982.9 | 994.2 | 15 (Browser: 1, GPU: 1, Tab: 13) | 215.2 / 53.4 / 7.9 | 13 | 1 / 11 / 10 / 10 |
| leak-5-finished | 761.0 | 559.1 | 5 (Browser: 1, GPU: 1, Tab: 3) | 208.6 / 55.9 / 9.2 | 3 | 0 / 1 / 0 / 0 |
| leak-6-live | 2011.1 | 1027.0 | 15 (Browser: 1, GPU: 1, Tab: 13) | 238.9 / 67.5 / 13.4 | 13 | 1 / 11 / 10 / 10 |
| leak-6-finished | 791.1 | 596.6 | 5 (Browser: 1, GPU: 1, Tab: 3) | 231.5 / 70.1 / 14.8 | 3 | 0 / 1 / 0 / 0 |
| leak-7-live | 1993.2 | 1022.2 | 15 (Browser: 1, GPU: 1, Tab: 13) | 234.1 / 50.0 / 7.8 | 13 | 1 / 11 / 10 / 10 |
| leak-7-finished | 782.7 | 595.8 | 5 (Browser: 1, GPU: 1, Tab: 3) | 228.6 / 52.6 / 9.2 | 3 | 0 / 1 / 0 / 0 |
| leak-8-live | 1989.5 | 1014.6 | 15 (Browser: 1, GPU: 1, Tab: 13) | 224.7 / 49.0 / 6.6 | 13 | 1 / 11 / 10 / 10 |
| leak-8-finished | 776.0 | 590.6 | 5 (Browser: 1, GPU: 1, Tab: 3) | 224.0 / 52.9 / 9.2 | 3 | 0 / 1 / 0 / 0 |
| leak-9-live | 2009.6 | 1041.6 | 15 (Browser: 1, GPU: 1, Tab: 13) | 241.2 / 71.7 / 16.1 | 13 | 1 / 11 / 10 / 10 |
| leak-9-finished | 771.0 | 592.4 | 5 (Browser: 1, GPU: 1, Tab: 3) | 223.3 / 47.2 / 5.4 | 3 | 0 / 1 / 0 / 0 |
| leak-10-live | 1982.1 | 1015.7 | 15 (Browser: 1, GPU: 1, Tab: 13) | 231.7 / 45.6 / 4.6 | 13 | 1 / 11 / 10 / 10 |
| leak-10-finished | 768.1 | 592.3 | 5 (Browser: 1, GPU: 1, Tab: 3) | 226.0 / 48.3 / 6.1 | 3 | 0 / 1 / 0 / 0 |
