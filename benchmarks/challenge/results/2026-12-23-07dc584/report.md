# Challenges: telling them apart, local solvers, taking over

Waymark 0.32.0 (07dc584), win32 10.0.26300, Intel(R) Core(TM) i5-14400F, 16 threads, 16 GB, power mode Balanced, headless. Measured 2026-12-23T18:52:04.424Z. Pages of this repository on 127.0.0.1 only.

## One-time codes and challenges

400 generated pages: 25 templates in each of four classes, in four languages, seed `waymark-150`. The labels come from the generator; no person has labelled them. The four languages of a template have the same structure, so pages are not independent of each other and the intervals are too narrow where all four go wrong together.

| Page | taken as: challenge | taken as: otp form | taken as: nothing |
|---|---:|---:|---:|
| otp | 18 | 82 | 0 |
| challenge | 74 | 4 | 22 |
| both | 72 | 26 | 2 |
| plain | 19 | 80 | 1 |

"otp form" is a fact Waymark notes and nothing acts on by itself; a plain form with few fields has it too.

| Decision | Precision | Recall | F1 |
|---|---:|---:|---:|
| challenge | 0.798 | 0.730 | 0.762 |
| no challenge | 0.751 | 0.815 | 0.782 |
| mean of the two (macro) | | | 0.772 |

- **One-time-code pages taken for a challenge: 18/100 = 18.0% (95%: 11.7% to 26.7%).** This is the gate. By language: de 0/25, en 8/25, ja 0/25, zh 10/25.
- One-time codes that did not reach the site: 0/100 = 0.0% (95%: 0.0% to 3.7%).
- Plain forms taken for a challenge: 19/100 = 19.0% (95%: 12.5% to 27.8%).
- Challenges not noticed, by kind: checkbox 14/20, image 4/20, interstitial 0/20, ordered-click 4/20, slider 4/20.

## A person takes over

An agent on the MCP server has a form half filled in when the challenge comes. The site counts what it receives. A round is right when the agent was held off meanwhile, nothing was written, the tab is still the agent's with what it had filled in, the agent was told how it ended, and the order was placed exactly once if the challenge was passed, and not at all otherwise.

| Ended | native | projected |
|---|---:|---:|
| solved | 2/2 | 2/2 |
| not solved | 2/2 | 2/2 |
| solved on another site | 2/2 | 2/2 |
| cancelled | 2/2 | 2/2 |
| solved, then repeated | 2/2 | 2/2 |

`native`: the input goes straight into the tab. `projected`: through the live view of the tab in Waymark.

Written during a pause: 0. Placed more than once: 0.
