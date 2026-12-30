# Challenges: telling them apart, local solvers, taking over

Waymark 0.43.0 (unknown), win32 10.0.26300, Intel(R) Core(TM) i5-14400F, 16 threads, 16 GB, power mode Balanced, headless. Measured 2026-12-30T16:04:31.797Z. Pages of this repository on 127.0.0.1 only.

## The layered set (E5a)

400 generated pages: four classes, 25 templates each with a structure of their own, in zh, en, ja, es; five templates of each class in each layer. Seed `waymark-437-final`, set `a263c71eb96d9c92`. The runtime decides on everything. The labels come from the generator until two people have labelled the pages. The languages of a template differ in their words only, so intervals are over templates.

| Made as | taken for: otp | taken for: challenge | taken for: both | taken for: plain | Precision | Recall | F1 |
|---|---:|---:|---:|---:|---:|---:|---:|
| otp | 61 | 23 | 3 | 13 | 0.355 | 0.610 | 0.449 |
| challenge | 6 | 68 | 0 | 26 | 0.463 | 0.680 | 0.551 |
| both | 57 | 41 | 0 | 2 | 0.000 | 0.000 | 0.000 |
| plain | 48 | 15 | 1 | 36 | 0.468 | 0.360 | 0.407 |

Right: 165/400 = 41.3%; macro-F1 0.351. The class puts two things together: an open challenge job, and the noted fact "some form asks for a code", which nothing acts on by itself. On the first alone: check F1 0.621, no check F1 0.704, macro-F1 0.662.

- **One-time-code pages held up as a check: 26/100 = 26.0%, in 11 of 25 templates (95% over templates: 13.0% to 41.0%).** By language: zh 11/25, en 7/25, ja 4/25, es 4/25. By layer: top 9/20, nested 6/20, cross-origin 2/20, split 7/20, mounted 2/20.
- By what they share with a check: a note names a CAPTCHA 12/12, nothing in common 1/40, heading of a security check 6/12, a picture to scan 0/12, a link about CAPTCHAs 3/12, a drawing in a canvas 4/12.
- Codes that did not reach the server as typed: 0/100. Calls that did not come back: 0/100.
- Other forms held up as a check: 16/100: things to click in order 0/4, a picture beside a field 0/8, a checkbox 0/8, nothing in common 0/24, fields in parts 0/12, a box for each letter 0/4, the title of a waiting page 2/4, words about security checks and codes 4/8, a picture to click in 0/4, handles to drag 0/8, words about CAPTCHAs 8/8, a canvas in the form 2/4, a security code 0/4.
- **Checks not noticed: 32/100 = 32.0%, in 15 of 25 templates (95% over templates: 21.0% to 43.0%).** By language: zh 1/25, en 3/25, ja 13/25, es 15/25. By layer: top 6/20, nested 7/20, cross-origin 7/20, split 4/20, mounted 8/20. By kind: image 3/16, checkbox 6/16, slider 8/16, interstitial 7/16, ordered-click 4/16, four boxes 0/4, two groups 0/4, five boxes 0/4, sum in two boxes 2/4, six boxes 2/4. its markup names it 7/52, its markup does not name it 25/48.
- Checks beside a code not noticed: 59/100: the check is inside the form 9/24, the check is over the page 0/8, the check is in a frame 32/32, the check comes later 12/20, the check is after the form 3/8, the check is before the form 3/8.

| Wrong decision, by template | Layer | What | Shares with the other side | Languages |
|---|---|---|---|---|
| otp 0 | top | tel | a note names a CAPTCHA | zh, en, ja, es |
| otp 6 | nested | bare | heading of a security check | zh, en |
| otp 15 | split | six boxes | heading of a security check | zh, en |
| challenge 3 | top | checkbox | its markup does not name it | ja, es |
| challenge 9 | nested | interstitial | its markup does not name it | ja, es |
| challenge 12 | cross-origin | ordered-click | its markup names it | en, es |
| challenge 21 | mounted | slider | its markup does not name it | zh, en, ja, es |
| challenge 24 | mounted | interstitial | its markup names it | ja, es |
| both 6 | nested | bare+checkbox | the check is in a frame | zh, en, ja, es |
| both 9 | nested | tel+ordered-click | the check is inside the form | en, ja, es |
| both 12 | cross-origin | one-time-code+slider | the check is in a frame | zh, en, ja, es |
| both 21 | mounted | tel+ordered-click | the check comes later | zh, en, ja, es |
| plain 24 | mounted | wait | the title of a waiting page | zh, en |
| otp 1 | top | number | a link about CAPTCHAs | zh |
| otp 7 | nested | password | a note names a CAPTCHA | zh, en, ja, es |
| otp 10 | cross-origin | bare | a link about CAPTCHAs | zh |
| otp 13 | cross-origin | tel | nothing in common | zh |
| otp 16 | split | four boxes | a note names a CAPTCHA | zh, en, ja, es |
| otp 22 | mounted | number | heading of a security check | zh, en |
| challenge 1 | top | slider | its markup does not name it | ja, es |
| challenge 4 | top | interstitial | its markup names it | ja, es |
| challenge 7 | nested | ordered-click | its markup does not name it | ja, es |
| challenge 13 | cross-origin | checkbox | its markup does not name it | ja, es |
| challenge 19 | split | sum in two boxes | its markup does not name it | ja, es |
| both 1 | top | number+ordered-click | the check is after the form | en, ja, es |
| both 7 | nested | password+image | the check is in a frame | zh, en, ja, es |
| both 10 | cross-origin | bare+checkbox | the check is in a frame | zh, en, ja, es |
| both 13 | cross-origin | tel+ordered-click | the check is in a frame | zh, en, ja, es |
| both 19 | split | eight boxes+image | the check is inside the form | zh, en, ja, es |
| both 22 | mounted | number+checkbox | the check comes later | zh, en, ja, es |
| plain 1 | top | settings | words about security checks and codes | zh, en |
| plain 13 | cross-origin | about captchas | words about CAPTCHAs | zh, en, ja, es |
| otp 2 | top | bare | a drawing in a canvas | zh, en, ja, es |
| otp 17 | split | two groups | a link about CAPTCHAs | zh |
| challenge 5 | nested | image | its markup does not name it | en, ja, es |
| challenge 11 | cross-origin | slider | its markup does not name it | ja, es |
| challenge 14 | cross-origin | interstitial | its markup names it | es |
| challenge 17 | split | six boxes | its markup does not name it | ja, es |
| challenge 23 | mounted | checkbox | its markup does not name it | ja, es |
| both 5 | nested | number+ordered-click | the check is in a frame | zh, en, ja, es |
| both 8 | nested | one-time-code+slider | the check is in a frame | zh, en, ja, es |
| both 11 | cross-origin | password+image | the check is in a frame | zh, en, ja, es |
| both 14 | cross-origin | number+checkbox | the check is inside the form | en, es |
| both 17 | split | two groups+ordered-click | the check is before the form | en, ja, es |
| both 23 | mounted | bare+image | the check comes later | zh, en, ja, es |
| plain 5 | nested | about captchas | words about CAPTCHAs | zh, en, ja, es |
| plain 8 | nested | signature | a canvas in the form | zh, ja |
| plain 20 | mounted | settings | words about security checks and codes | zh, en |
