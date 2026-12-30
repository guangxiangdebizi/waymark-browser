# Challenges: telling them apart, local solvers, taking over

Waymark 0.43.0 (048783af), win32 10.0.26300, Intel(R) Core(TM) i5-14400F, 16 threads, 16 GB, power mode Balanced, headless. Measured 2026-12-30T16:03:13.020Z. Pages of this repository on 127.0.0.1 only.

## The layered set (E5a)

400 generated pages: four classes, 25 templates each with a structure of their own, in zh, en, ja, es; five templates of each class in each layer. Seed `waymark-437-final`, set `a263c71eb96d9c92`. The runtime decides on everything. The labels come from the generator until two people have labelled the pages. The languages of a template differ in their words only, so intervals are over templates.

| Made as | taken for: otp | taken for: challenge | taken for: both | taken for: plain | Precision | Recall | F1 |
|---|---:|---:|---:|---:|---:|---:|---:|
| otp | 100 | 0 | 0 | 0 | 0.794 | 1.000 | 0.885 |
| challenge | 0 | 100 | 0 | 0 | 1.000 | 1.000 | 1.000 |
| both | 0 | 0 | 100 | 0 | 1.000 | 1.000 | 1.000 |
| plain | 26 | 0 | 0 | 74 | 1.000 | 0.740 | 0.851 |

Right: 374/400 = 93.5%; macro-F1 0.934. The class puts two things together: an open challenge job, and the noted fact "some form asks for a code", which nothing acts on by itself. On the first alone: check F1 1.000, no check F1 1.000, macro-F1 1.000.

- **One-time-code pages held up as a check: 0/100 = 0.0%, in 0 of 25 templates (95% over templates: 0.0% to 0.0%).** By language: zh 0/25, en 0/25, ja 0/25, es 0/25. By layer: top 0/20, nested 0/20, cross-origin 0/20, split 0/20, mounted 0/20. None in 25 independent templates still allows up to 11.3% (one-sided 95%).
- By what they share with a check: a note names a CAPTCHA 0/12, nothing in common 0/40, heading of a security check 0/12, a picture to scan 0/12, a link about CAPTCHAs 0/12, a drawing in a canvas 0/12.
- Codes that did not reach the server as typed: 0/100. Calls that did not come back: 0/100.
- Other forms held up as a check: 0/100: things to click in order 0/4, a picture beside a field 0/8, a checkbox 0/8, nothing in common 0/24, fields in parts 0/12, a box for each letter 0/4, the title of a waiting page 0/4, words about security checks and codes 0/8, a picture to click in 0/4, handles to drag 0/8, words about CAPTCHAs 0/8, a canvas in the form 0/4, a security code 0/4.
- **Checks not noticed: 0/100 = 0.0%, in 0 of 25 templates (95% over templates: 0.0% to 0.0%).** By language: zh 0/25, en 0/25, ja 0/25, es 0/25. By layer: top 0/20, nested 0/20, cross-origin 0/20, split 0/20, mounted 0/20. By kind: image 0/16, checkbox 0/16, slider 0/16, interstitial 0/16, ordered-click 0/16, four boxes 0/4, two groups 0/4, five boxes 0/4, sum in two boxes 0/4, six boxes 0/4. its markup names it 0/52, its markup does not name it 0/48.
- Checks beside a code not noticed: 0/100: the check is inside the form 0/24, the check is over the page 0/8, the check is in a frame 0/32, the check comes later 0/20, the check is after the form 0/8, the check is before the form 0/8.

| Wrong decision, by template | Layer | What | Shares with the other side | Languages |
|---|---|---|---|---|
