# Memory benchmark: ab84a6d

| Phase | Working set MiB | Private MiB | Processes by type | Main RSS / heap / external MiB | WebContents | Tasks / tab owners / refs / hashes |
|---|---:|---:|---|---:|---:|---:|
| idle | 566.7 | 315.0 | 5 (Browser: 1, GPU: 1, Tab: 3) | 177.0 / 47.6 / 5.2 | 3 | 0 / 1 / 0 / 0 |
| 40-open | 5647.5 | 2278.9 | 45 (Browser: 1, GPU: 1, Tab: 43) | 263.0 / 63.6 / 8.9 | 43 | 2 / 41 / 0 / 0 |
| 40-operated | 5732.0 | 2353.8 | 45 (Browser: 1, GPU: 1, Tab: 43) | 237.7 / 53.3 / 7.4 | 43 | 2 / 41 / 40 / 40 |
| 40-disconnected | 5627.3 | 2325.7 | 44 (Browser: 1, GPU: 1, Tab: 42) | 237.9 / 53.7 / 7.4 | 42 | 2 / 41 / 40 / 40 |
| 40-disconnected+60s | 704.2 | 442.8 | 5 (Browser: 1, GPU: 1, Tab: 3) | 211.1 / 56.0 / 8.4 | 3 | 2 / 1 / 0 / 40 |
| 40-finished | 689.2 | 429.7 | 5 (Browser: 1, GPU: 1, Tab: 3) | 208.7 / 46.9 / 6.6 | 3 | 2 / 1 / 0 / 40 |
| 10-operated | 2004.7 | 951.5 | 15 (Browser: 1, GPU: 1, Tab: 13) | 211.4 / 49.6 / 6.7 | 13 | 3 / 11 / 10 / 10 |
| 10-finished | 776.3 | 519.3 | 5 (Browser: 1, GPU: 1, Tab: 3) | 202.1 / 48.8 / 6.4 | 3 | 3 / 1 / 0 / 10 |
| leak-1-live | 2000.6 | 952.2 | 15 (Browser: 1, GPU: 1, Tab: 13) | 213.9 / 49.6 / 5.2 | 13 | 4 / 11 / 10 / 10 |
| leak-1-finished | 777.4 | 523.7 | 5 (Browser: 1, GPU: 1, Tab: 3) | 207.5 / 52.0 / 6.5 | 3 | 4 / 1 / 0 / 10 |
| leak-2-live | 2001.8 | 958.8 | 15 (Browser: 1, GPU: 1, Tab: 13) | 211.5 / 52.3 / 6.8 | 13 | 5 / 11 / 10 / 10 |
| leak-2-finished | 776.0 | 529.3 | 5 (Browser: 1, GPU: 1, Tab: 3) | 211.6 / 54.8 / 8.1 | 3 | 5 / 1 / 0 / 10 |
| leak-3-live | 2018.1 | 982.7 | 15 (Browser: 1, GPU: 1, Tab: 13) | 228.8 / 45.6 / 5.5 | 13 | 6 / 11 / 10 / 10 |
| leak-3-finished | 789.5 | 550.6 | 5 (Browser: 1, GPU: 1, Tab: 3) | 222.1 / 48.2 / 6.9 | 3 | 6 / 1 / 0 / 10 |
| leak-4-live | 2020.1 | 989.9 | 15 (Browser: 1, GPU: 1, Tab: 13) | 232.5 / 46.8 / 6.2 | 13 | 7 / 11 / 10 / 10 |
| leak-4-finished | 783.1 | 550.2 | 5 (Browser: 1, GPU: 1, Tab: 3) | 225.3 / 49.3 / 7.5 | 3 | 7 / 1 / 0 / 10 |
| leak-5-live | 2015.8 | 989.5 | 15 (Browser: 1, GPU: 1, Tab: 13) | 231.9 / 45.5 / 5.2 | 13 | 8 / 11 / 10 / 10 |
| leak-5-finished | 790.5 | 561.4 | 5 (Browser: 1, GPU: 1, Tab: 3) | 225.1 / 47.9 / 6.6 | 3 | 8 / 1 / 0 / 10 |
| leak-6-live | 2013.0 | 990.2 | 15 (Browser: 1, GPU: 1, Tab: 13) | 230.7 / 45.4 / 4.7 | 13 | 9 / 11 / 10 / 10 |
| leak-6-finished | 784.6 | 557.5 | 5 (Browser: 1, GPU: 1, Tab: 3) | 223.7 / 47.9 / 6.0 | 3 | 9 / 1 / 0 / 10 |
| leak-7-live | 2014.4 | 992.9 | 15 (Browser: 1, GPU: 1, Tab: 13) | 231.6 / 53.6 / 8.7 | 13 | 10 / 11 / 10 / 10 |
| leak-7-finished | 790.7 | 567.3 | 5 (Browser: 1, GPU: 1, Tab: 3) | 231.1 / 56.2 / 10.1 | 3 | 10 / 1 / 0 / 10 |
| leak-8-live | 2047.4 | 1039.0 | 15 (Browser: 1, GPU: 1, Tab: 13) | 264.9 / 59.9 / 11.2 | 13 | 11 / 11 / 10 / 10 |
| leak-8-finished | 810.2 | 600.3 | 5 (Browser: 1, GPU: 1, Tab: 3) | 261.5 / 62.6 / 12.6 | 3 | 11 / 1 / 0 / 10 |
| leak-9-live | 2042.4 | 1038.5 | 15 (Browser: 1, GPU: 1, Tab: 13) | 268.1 / 56.2 / 9.9 | 13 | 12 / 11 / 10 / 10 |
| leak-9-finished | 815.6 | 610.1 | 5 (Browser: 1, GPU: 1, Tab: 3) | 261.9 / 58.7 / 11.3 | 3 | 12 / 1 / 0 / 10 |
| leak-10-live | 1978.3 | 972.5 | 15 (Browser: 1, GPU: 1, Tab: 13) | 206.5 / 50.5 / 7.6 | 13 | 13 / 11 / 10 / 10 |
| leak-10-finished | 731.5 | 520.0 | 5 (Browser: 1, GPU: 1, Tab: 3) | 202.9 / 50.0 / 8.2 | 3 | 13 / 1 / 0 / 10 |
