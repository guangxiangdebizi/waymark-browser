# Challenges: telling them apart, local solvers, taking over

Waymark 0.29.0 (75907552), win32 10.0.26300, Intel(R) Core(TM) i5-14400F, 16 threads, 16 GB, power mode Balanced, headless. Measured 2026-12-29T08:06:08.425Z. Pages of this repository on 127.0.0.1 only.

## The layered set (E5a)

400 generated pages: four classes, 25 templates each with a structure of their own, in zh, en, ja, es; five templates of each class in each layer. Seed `waymark-e5a-1`, set `61b37d3c3a9bce92`. The runtime decides on everything. The labels come from the generator until two people have labelled the pages. The languages of a template differ in their words only, so intervals are over templates.

| Made as | taken for: otp | taken for: challenge | taken for: both | taken for: plain | Precision | Recall | F1 |
|---|---:|---:|---:|---:|---:|---:|---:|
| otp | 57 | 36 | 1 | 6 | 0.341 | 0.570 | 0.427 |
| challenge | 8 | 51 | 0 | 41 | 0.357 | 0.510 | 0.420 |
| both | 58 | 36 | 0 | 6 | 0.000 | 0.000 | 0.000 |
| plain | 44 | 20 | 0 | 36 | 0.404 | 0.360 | 0.381 |

Right: 144/400 = 36.0%; macro-F1 0.307. The class puts two things together: an open challenge job, and the noted fact "some form asks for a code", which nothing acts on by itself. On the first alone: check F1 0.506, no check F1 0.627, macro-F1 0.567.

- **One-time-code pages held up as a check: 37/100 = 37.0%, in 12 of 25 templates (95% over templates: 20.0% to 55.0%).** By language: zh 12/25, en 10/25, ja 8/25, es 7/25. By layer: top 10/20, nested 2/20, cross-origin 11/20, split 6/20, mounted 8/20.
- By what they share with a check: heading of a security check 6/12, a note names a CAPTCHA 12/12, a link about CAPTCHAs 12/12, nothing in common 1/40, a drawing in a canvas 6/12, a picture to scan 0/12.
- Codes that did not reach the server as typed: 46/100. Calls that did not come back: 0/100.
- Other forms held up as a check: 20/100: nothing in common 0/24, handles to drag 0/8, the title of a waiting page 2/4, things to click in order 0/4, words about security checks and codes 4/8, a picture beside a field 0/8, a picture to click in 4/4, words about CAPTCHAs 8/8, a checkbox 0/8, a canvas in the form 2/4, fields in parts 0/12, a security code 0/4, a box for each letter 0/4.
- **Checks not noticed: 49/100 = 49.0%, in 15 of 25 templates (95% over templates: 32.0% to 66.0%).** By language: zh 10/25, en 10/25, ja 14/25, es 15/25. By layer: top 10/20, nested 7/20, cross-origin 10/20, split 8/20, mounted 14/20. By kind: image 0/16, slider 13/16, ordered-click 8/16, checkbox 12/16, interstitial 8/16, four boxes 4/4, five boxes 0/4, six boxes 4/4, two groups 0/4, sum in two boxes 0/4. its markup names it 11/52, its markup does not name it 38/48.
- Checks beside a code not noticed: 64/100: the check is inside the form 10/24, the check is after the form 4/8, the check is before the form 3/8, the check is over the page 4/8, the check is in a frame 32/32, the check comes later 11/20.

| Wrong decision, by template | Layer | What | Shares with the other side | Languages |
|---|---|---|---|---|
| otp 0 | top | one-time-code | heading of a security check | zh, en |
| otp 1 | top | tel | a note names a CAPTCHA | zh, en, ja, es |
| otp 2 | top | number | a link about CAPTCHAs | zh, en, ja, es |
| otp 7 | nested | bare | heading of a security check | zh, en |
| otp 10 | cross-origin | number | a note names a CAPTCHA | zh, en, ja, es |
| otp 11 | cross-origin | bare | a link about CAPTCHAs | zh, en, ja, es |
| otp 12 | cross-origin | password | a drawing in a canvas | zh, ja |
| otp 13 | cross-origin | one-time-code | nothing in common | zh |
| otp 16 | split | four boxes | heading of a security check | zh, en |
| otp 17 | split | two groups | a note names a CAPTCHA | zh, en, ja, es |
| otp 20 | mounted | password | a link about CAPTCHAs | zh, en, ja, es |
| otp 21 | mounted | one-time-code | a drawing in a canvas | zh, en, ja, es |
| challenge 1 | top | slider | its markup does not name it | zh, en, ja, es |
| challenge 3 | top | checkbox | its markup does not name it | zh, en, ja, es |
| challenge 4 | top | interstitial | its markup names it | ja, es |
| challenge 6 | nested | slider | its markup names it | es |
| challenge 7 | nested | ordered-click | its markup does not name it | zh, en, ja, es |
| challenge 9 | nested | interstitial | its markup does not name it | ja, es |
| challenge 11 | cross-origin | slider | its markup does not name it | zh, en, ja, es |
| challenge 13 | cross-origin | checkbox | its markup does not name it | zh, en, ja, es |
| challenge 14 | cross-origin | interstitial | its markup names it | ja, es |
| challenge 15 | split | four boxes | its markup does not name it | zh, en, ja, es |
| challenge 17 | split | six boxes | its markup does not name it | zh, en, ja, es |
| challenge 21 | mounted | slider | its markup does not name it | zh, en, ja, es |
| challenge 22 | mounted | ordered-click | its markup names it | zh, en, ja, es |
| challenge 23 | mounted | checkbox | its markup does not name it | zh, en, ja, es |
| challenge 24 | mounted | interstitial | its markup names it | ja, es |
| both 1 | top | tel+slider | the check is after the form | zh, en, ja, es |
| both 3 | top | bare+checkbox | the check is over the page | zh, en, ja, es |
| both 5 | nested | tel+slider | the check is in a frame | zh, en, ja, es |
| both 6 | nested | number+ordered-click | the check is in a frame | zh, en, ja, es |
| both 7 | nested | bare+checkbox | the check is in a frame | zh, en, ja, es |
| both 8 | nested | password+image | the check is in a frame | zh, en, ja, es |
| both 9 | nested | one-time-code+slider | the check is inside the form | en, es |
| both 10 | cross-origin | number+ordered-click | the check is in a frame | zh, en, ja, es |
| both 11 | cross-origin | bare+checkbox | the check is in a frame | zh, en, ja, es |
| both 12 | cross-origin | password+image | the check is in a frame | zh, en, ja, es |
| both 13 | cross-origin | one-time-code+slider | the check is in a frame | zh, en, ja, es |
| both 15 | split | six boxes+checkbox | the check is inside the form | zh, en, ja, es |
| both 17 | split | two groups+slider | the check is before the form | en, ja, es |
| both 19 | split | eight boxes+checkbox | the check is inside the form | zh, en, ja, es |
| both 21 | mounted | one-time-code+slider | the check comes later | en, ja, es |
| both 22 | mounted | tel+ordered-click | the check comes later | zh, en, ja, es |
| both 23 | mounted | number+checkbox | the check comes later | zh, en, ja, es |
| plain 2 | top | wait | the title of a waiting page | zh, en |
| plain 4 | top | settings | words about security checks and codes | zh, en |
| plain 7 | nested | seats | a picture to click in | zh, en, ja, es |
| plain 8 | nested | about captchas | words about CAPTCHAs | zh, en, ja, es |
| plain 11 | cross-origin | signature | a canvas in the form | zh, ja |
| plain 21 | mounted | about captchas | words about CAPTCHAs | zh, en, ja, es |
| plain 23 | mounted | settings | words about security checks and codes | zh, en |
