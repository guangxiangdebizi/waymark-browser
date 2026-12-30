# Challenges: telling them apart, local solvers, taking over

Waymark 0.43.0 (048783af), win32 10.0.26300, Intel(R) Core(TM) i5-14400F, 16 threads, 16 GB, power mode Balanced, headless. Measured 2026-12-30T16:11:17.049Z. Pages of this repository on 127.0.0.1 only.

## Local solvers, first try

300 samples of each kind, drawn from seed `waymark-150` for this measurement, read with ddddocr 1.6.1; opencv-python 5.1.0.95; onnxruntime 1.32.0. The server judges the first answer. They are no copies of a provider's challenges, and say nothing about how a solver does there.

| Kind | Right at first try | Handed to the AI or a person | Not noticed | Median time | P90 |
|---|---:|---:|---:|---:|---:|
| slider | 297/300 = 99.0% (95%: 97.1% to 99.7%) | 0/300 = 0.0% (95%: 0.0% to 1.3%) | 0 | 6.5 s | 7.0 s |

- slider: few shapes 98/100, more shapes 99/100, many shapes 100/100.
