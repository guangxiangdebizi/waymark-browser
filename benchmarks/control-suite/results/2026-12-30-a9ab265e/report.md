# Control suite

Waymark 0.43.0 (a9ab265e), Chromium 159.0.8154.113, headless, win32 10.0.26300, Intel(R) Core(TM) i5-14400F. Measured 2026-12-30T14:34:58.738Z. No model and no network were used.

## Hard pages

14 of 14 scenarios passed in every run. The page's or the server's own record decides.

| Scenario | Passed | Median time | Problem |
|---|---:|---:|---|
| Fill and send a form in a frame of another site | 3/3 | 8072 ms |  |
| Fill and save inside two levels of shadow DOM | 3/3 | 5398 ms |  |
| Give two files to a hidden file input behind a button | 3/3 | 271 ms |  |
| Go on after an alert, and answer a confirm without agreeing to it | 3/3 | 4188 ms |  |
| Go on in a window that a click opened, and back | 3/3 | 7683 ms |  |
| Download a file behind a link | 3/3 | 205 ms |  |
| Keep a file that the page made itself | 3/3 | 2097 ms |  |
| Write two paragraphs into a rich text editor | 3/3 | 15706 ms |  |
| Click a marker drawn on a canvas | 3/3 | 801 ms |  |
| Hit the same person after the list was drawn anew | 3/3 | 4319 ms |  |
| Work on a page whose last picture takes 12 s | 3/3 | 2238 ms |  |
| Work on a page whose server answers after 12 s | 3/3 | 14096 ms |  |
| Drag a card to a lane (HTML5 drag and drop) | 3/3 | 4899 ms |  |
| Drag a handle by 220 px (pointer events) | 3/3 | 4448 ms |  |

### Where the time of an action goes

`settle` is what no other stage took: waiting for the page and checking the result. p95 needs 20 actions.

| Stage | Actions | P50 | P95 |
|---|---:|---:|---:|
| probe | 57 | 16 ms | 27 ms |
| pace | 57 | 1491 ms | 2304 ms |
| pointer | 57 | 208 ms | 322 ms |
| type | 57 | 0 ms | 11197 ms |
| capture | 57 | 0.01 ms | 25 ms |
| challenge | 57 | 6.73 ms | 16 ms |
| settle | 57 | 331 ms | 3081 ms |
| total | 57 | 2281 ms | 13561 ms |

## Input as the page receives it

The same clicks, text and scroll by each arm. A value is judged only where a figure about people has been published; a range is that of the people measured there and no test for bots.

| Measure | Waymark, default settings | Playwright alone | People | Source |
|---|---:|---:|---|---|
| Events with isTrusted (%) | 100 | 100 | Events sent through DevTools are trusted, for both arms. Only script-made events are not. |  |
| Key hold, mean (ms) | 121.1 | 0.81 **outside** | 68.49 to 164.01 (116.25 ± 2 × 23.88) | Dhakal et al. 2018 |
| Key hold, coefficient of variation | 0.35 | 0.46 | No published value within a person was found. |  |
| Time from key to key, mean (ms) | 238.9 | 1.25 **outside** | 60 to 900 (no typist under about 60 ms; slow typists up to 900 ms) | Dhakal et al. 2018 |
| Keys pressed before the last one was let go (%) | 17.4 | 0 | People: 25 ± 17% (Dhakal et al. 2018). Slow typists use nearly none, so none is no sign of a machine. |  |
| Movement error: mean distance from the straight line (px) | 4.28 | 0 **outside** | 2.2 to 21 (11.6 ± 2 × 4.7) | MacKenzie et al. 2001 |
| Movement variability: spread around a parallel to it (px) | 3.59 | 0 **outside** | 2.7 to 18.3 (10.5 ± 2 × 3.9) | MacKenzie et al. 2001 |
| Changes of direction across the line (per move) | 1.42 **outside** | 0 **outside** | 1.6 to 5.6 (3.6 ± 2 × 1) | MacKenzie et al. 2001 |
| Crossings of the straight line (per move) | 0.67 **outside** | 0 **outside** | 1.3 to 2.1 (1.7 ± 2 × 0.2) | MacKenzie et al. 2001 |
| Target entered again (per move) | 0 | 0 | People: 0.07 ± 0.04 (MacKenzie et al. 2001). Too rare to judge a run of this size. |  |
| Share of the move after its peak speed (%) | 56.8 | 0 **outside** | 55 to 81.4 (ordinary pointing 55 to 65%, mouse 71.0%, pen 81.4%) | Phillips et al. 2000 |
| Duration of a move, median (ms) | 235.9 | 0 | People: 643 ms with a mouse, other targets (Phillips, Triggs 2000). |  |
| Straight distance to path length | 1 | n/a | No published value for this layout was found. |  |
| Speed within a move, coefficient of variation | 0.58 | n/a | No published value was found. |  |
| Spread of the clicks on a target, SD to target width | 0.11 | 0 | Reference point 0.242: 4% of the clicks miss (Soukoreff, MacKenzie 2004). No lower bound is published. |  |
| Mouse button hold, median (ms) | 54.9 | 0 | No published value was found. |  |
| Wheel events for one scroll of 900 px | 5 | 1 | A notched wheel sends steps, a touchpad a decaying series. No published value was found. |  |
| Last wheel step to the largest | 1 | 1 | Under 1 where a scroll dies away. |  |

- Waymark, default settings: 5 of 7 judged measures are inside the range; outside: changes of direction across the line; crossings of the straight line.
- Playwright alone: 0 of 7 judged measures are inside the range; outside: key hold, mean; time from key to key, mean; movement error: mean distance from the straight line; movement variability: spread around a parallel to it; changes of direction across the line; crossings of the straight line; share of the move after its peak speed.

### Sources

- Dhakal, Feit, Kristensson, Oulasvirta (2018). [Observations on Typing from 136 Million Keystrokes](https://www.pokristensson.com/pubs/DhakalEtAlCHI2018.pdf). CHI 2018, Table 3 and "Results". 168,960 volunteers, transcription typing, physical keyboards.
- MacKenzie, Kauppinen, Silfverberg (2001). [Accuracy Measures for Evaluating Computer Pointing Devices](https://www.yorku.ca/mack/CHI01.htm). CHI 2001, Table 1 (mouse). 12 participants, 16 targets of 30 px on a circle of 400 px, the layout used here.
- Phillips, Triggs (2000). [Cursor Control Device Characteristics](https://distantreader.org/stacks/journals/ajis02/ajis02-269.htm). AJIS 7(2), Table 1 and the text on deceleration. targets of 6 and 12 mm at 53.5 and 107 mm.
- Soukoreff, MacKenzie (2004). [Towards a standard for pointing device evaluation, perspectives on 27 years of Fitts' law research in HCI](https://www.yorku.ca/mack/ijhcs2004.html). IJHCS 61(6), effective target width We = 4.133 SD.
