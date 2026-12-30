# Challenges: telling them apart, local solvers, taking over

Waymark 0.43.0 (048783af), win32 10.0.26300, Intel(R) Core(TM) i5-14400F, 16 threads, 16 GB, power mode Balanced, headless. Measured 2026-12-30T16:22:54.610Z. Pages of this repository on 127.0.0.1 only.

## Local solvers, first try

100 samples of each kind, drawn from seed `waymark-150` for this measurement, read with ddddocr 1.6.1; opencv-python 5.1.0.95; onnxruntime 1.32.0. The server judges the first answer. They are no copies of a provider's challenges, and say nothing about how a solver does there.

| Kind | Right at first try | Handed to the AI or a person | Not noticed | Median time | P90 |
|---|---:|---:|---:|---:|---:|
| slider_reveal | 100/100 = 100.0% (95%: 96.3% to 100.0%) | 0/100 = 0.0% (95%: 0.0% to 3.7%) | 0 | 5.6 s | 6.7 s |
| text_image | 93/100 = 93.0% (95%: 86.3% to 96.6%) | 0/100 = 0.0% (95%: 0.0% to 3.7%) | 0 | 1.0 s | 1.2 s |
| click_sequence | 89/100 = 89.0% (95%: 81.4% to 93.7%) | 11/100 = 11.0% (95%: 6.3% to 18.6%) | 0 | 6.3 s | 7.5 s |

- slider_reveal: on hover 25/25, on press 25/25, on hover, with the piece 25/25, on press, with the piece 25/25.
- text_image: clean 33/34, some noise 31/33, heavy noise 29/33.
- click_sequence: 3 characters 33/34, 4 characters 28/33, 5 characters 28/33.
