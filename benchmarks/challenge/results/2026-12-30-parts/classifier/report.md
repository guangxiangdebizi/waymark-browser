# Challenges: telling them apart, local solvers, taking over

Waymark 0.43.0 (048783af), win32 10.0.26300, Intel(R) Core(TM) i5-14400F, 16 threads, 16 GB, power mode Balanced, headless. Measured 2026-12-30T16:05:58.853Z. Pages of this repository on 127.0.0.1 only.

## One-time codes and challenges

400 generated pages: 25 templates in each of four classes, in four languages, seed `waymark-150`. The labels come from the generator; no person has labelled them. The four languages of a template have the same structure, so pages are not independent of each other and the intervals are too narrow where all four go wrong together.

| Page | taken as: challenge | taken as: otp form | taken as: nothing |
|---|---:|---:|---:|
| otp | 0 | 100 | 0 |
| challenge | 100 | 0 | 0 |
| both | 100 | 0 | 0 |
| plain | 0 | 5 | 95 |

"otp form" is a fact Waymark notes and nothing acts on by itself; a plain form with few fields has it too.

| Decision | Precision | Recall | F1 |
|---|---:|---:|---:|
| challenge | 1.000 | 1.000 | 1.000 |
| no challenge | 1.000 | 1.000 | 1.000 |
| mean of the two (macro) | | | 1.000 |

- **One-time-code pages taken for a challenge: 0/100 = 0.0% (95%: 0.0% to 3.7%).** This is the gate. By language: de 0/25, en 0/25, ja 0/25, zh 0/25.
- One-time codes that did not reach the site: 0/100 = 0.0% (95%: 0.0% to 3.7%).
- Plain forms taken for a challenge: 0/100 = 0.0% (95%: 0.0% to 3.7%).
- Challenges not noticed, by kind: checkbox 0/20, image 0/20, interstitial 0/20, ordered-click 0/20, slider 0/20.
