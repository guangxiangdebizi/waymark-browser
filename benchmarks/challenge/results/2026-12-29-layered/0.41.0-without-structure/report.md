# Challenges: telling them apart, local solvers, taking over

Waymark 0.41.0 (02f91843), win32 10.0.26300, Intel(R) Core(TM) i5-14400F, 16 threads, 16 GB, power mode Balanced, headless. Measured 2026-12-29T07:55:42.029Z. Pages of this repository on 127.0.0.1 only.

## The layered set (E5a)

400 generated pages: four classes, 25 templates each with a structure of their own, in zh, en, ja, es; five templates of each class in each layer. Seed `waymark-e5a-1`, set `61b37d3c3a9bce92`. The runtime decides on title, words and their amount only. The labels come from the generator until two people have labelled the pages. The languages of a template differ in their words only, so intervals are over templates.

| Made as | taken for: otp | taken for: challenge | taken for: both | taken for: plain | Precision | Recall | F1 |
|---|---:|---:|---:|---:|---:|---:|---:|
| otp | 0 | 33 | 0 | 67 | n/a | 0.000 | 0.000 |
| challenge | 0 | 26 | 0 | 74 | 0.274 | 0.260 | 0.267 |
| both | 0 | 22 | 0 | 78 | n/a | 0.000 | 0.000 |
| plain | 0 | 14 | 0 | 86 | 0.282 | 0.860 | 0.425 |

Right: 112/400 = 28.0%; macro-F1 0.173. The class puts two things together: an open challenge job, and the noted fact "some form asks for a code", which nothing acts on by itself. On the first alone: check F1 0.325, no check F1 0.606, macro-F1 0.466.

- **One-time-code pages held up as a check: 33/100 = 33.0%, in 21 of 25 templates (95% over templates: 23.0% to 45.0%).** By language: zh 21/25, en 6/25, ja 3/25, es 3/25. By layer: top 9/20, nested 4/20, cross-origin 8/20, split 8/20, mounted 4/20.
- By what they share with a check: heading of a security check 6/12, a note names a CAPTCHA 12/12, a link about CAPTCHAs 3/12, nothing in common 8/40, a drawing in a canvas 3/12, a picture to scan 1/12.
- Codes that did not reach the server as typed: 0/100. Calls that did not come back: 0/100.
- Other forms held up as a check: 14/100: nothing in common 0/24, handles to drag 0/8, the title of a waiting page 2/4, things to click in order 0/4, words about security checks and codes 4/8, a picture beside a field 0/8, a picture to click in 0/4, words about CAPTCHAs 8/8, a checkbox 0/8, a canvas in the form 0/4, fields in parts 0/12, a security code 0/4, a box for each letter 0/4.
- **Checks not noticed: 74/100 = 74.0%, in 25 of 25 templates (95% over templates: 64.0% to 84.0%).** By language: zh 12/25, en 12/25, ja 25/25, es 25/25. By layer: top 14/20, nested 14/20, cross-origin 14/20, split 16/20, mounted 16/20. By kind: image 10/16, slider 14/16, ordered-click 12/16, checkbox 14/16, interstitial 8/16, four boxes 4/4, five boxes 2/4, six boxes 4/4, two groups 2/4, sum in two boxes 4/4. its markup names it 28/52, its markup does not name it 46/48.
- Checks beside a code not noticed: 78/100: the check is inside the form 18/24, the check is after the form 7/8, the check is before the form 6/8, the check is over the page 7/8, the check is in a frame 25/32, the check comes later 15/20.

| Wrong decision, by template | Layer | What | Shares with the other side | Languages |
|---|---|---|---|---|
| otp 0 | top | one-time-code | heading of a security check | zh, en |
| otp 1 | top | tel | a note names a CAPTCHA | zh, en, ja, es |
| otp 2 | top | number | a link about CAPTCHAs | zh |
| otp 3 | top | bare | nothing in common | zh |
| otp 4 | top | password | nothing in common | zh |
| otp 5 | nested | tel | a drawing in a canvas | zh |
| otp 7 | nested | bare | heading of a security check | zh, en |
| otp 9 | nested | one-time-code | nothing in common | zh |
| otp 10 | cross-origin | number | a note names a CAPTCHA | zh, en, ja, es |
| otp 11 | cross-origin | bare | a link about CAPTCHAs | zh |
| otp 12 | cross-origin | password | a drawing in a canvas | zh |
| otp 13 | cross-origin | one-time-code | nothing in common | zh |
| otp 14 | cross-origin | tel | nothing in common | zh |
| otp 15 | split | six boxes | a picture to scan | zh |
| otp 16 | split | four boxes | heading of a security check | zh, en |
| otp 17 | split | two groups | a note names a CAPTCHA | zh, en, ja, es |
| otp 19 | split | eight boxes | nothing in common | zh |
| otp 20 | mounted | password | a link about CAPTCHAs | zh |
| otp 21 | mounted | one-time-code | a drawing in a canvas | zh |
| otp 23 | mounted | number | nothing in common | zh |
| otp 24 | mounted | bare | nothing in common | zh |
| challenge 0 | top | image | its markup names it | ja, es |
| challenge 1 | top | slider | its markup does not name it | zh, en, ja, es |
| challenge 2 | top | ordered-click | its markup names it | ja, es |
| challenge 3 | top | checkbox | its markup does not name it | zh, en, ja, es |
| challenge 4 | top | interstitial | its markup names it | ja, es |
| challenge 5 | nested | image | its markup does not name it | zh, en, ja, es |
| challenge 6 | nested | slider | its markup names it | ja, es |
| challenge 7 | nested | ordered-click | its markup does not name it | zh, en, ja, es |
| challenge 8 | nested | checkbox | its markup names it | ja, es |
| challenge 9 | nested | interstitial | its markup does not name it | ja, es |
| challenge 10 | cross-origin | image | its markup names it | ja, es |
| challenge 11 | cross-origin | slider | its markup does not name it | zh, en, ja, es |
| challenge 12 | cross-origin | ordered-click | its markup names it | ja, es |
| challenge 13 | cross-origin | checkbox | its markup does not name it | zh, en, ja, es |
| challenge 14 | cross-origin | interstitial | its markup names it | ja, es |
| challenge 15 | split | four boxes | its markup does not name it | zh, en, ja, es |
| challenge 16 | split | five boxes | its markup names it | ja, es |
| challenge 17 | split | six boxes | its markup does not name it | zh, en, ja, es |
| challenge 18 | split | two groups | its markup names it | ja, es |
| challenge 19 | split | sum in two boxes | its markup does not name it | zh, en, ja, es |
| challenge 20 | mounted | image | its markup names it | ja, es |
| challenge 21 | mounted | slider | its markup does not name it | zh, en, ja, es |
| challenge 22 | mounted | ordered-click | its markup names it | zh, en, ja, es |
| challenge 23 | mounted | checkbox | its markup does not name it | zh, en, ja, es |
| challenge 24 | mounted | interstitial | its markup names it | ja, es |
| both 0 | top | one-time-code+image | the check is inside the form | en, ja, es |
| both 1 | top | tel+slider | the check is after the form | zh, en, ja, es |
| both 2 | top | number+ordered-click | the check is before the form | en, ja, es |
| both 3 | top | bare+checkbox | the check is over the page | en, ja, es |
| both 4 | top | password+image | the check is inside the form | en, ja, es |
| both 5 | nested | tel+slider | the check is in a frame | en, ja, es |
| both 6 | nested | number+ordered-click | the check is in a frame | en, ja, es |
| both 7 | nested | bare+checkbox | the check is in a frame | en, ja, es |
| both 8 | nested | password+image | the check is in a frame | zh, en, ja, es |
| both 9 | nested | one-time-code+slider | the check is inside the form | en, ja, es |
| both 10 | cross-origin | number+ordered-click | the check is in a frame | en, ja, es |
| both 11 | cross-origin | bare+checkbox | the check is in a frame | en, ja, es |
| both 12 | cross-origin | password+image | the check is in a frame | en, ja, es |
| both 13 | cross-origin | one-time-code+slider | the check is in a frame | en, ja, es |
| both 14 | cross-origin | tel+ordered-click | the check is inside the form | en, ja, es |
| both 15 | split | six boxes+checkbox | the check is inside the form | en, ja, es |
| both 16 | split | four boxes+image | the check is after the form | en, ja, es |
| both 17 | split | two groups+slider | the check is before the form | en, ja, es |
| both 18 | split | one field over six cells+ordered-click | the check is over the page | zh, en, ja, es |
| both 19 | split | eight boxes+checkbox | the check is inside the form | en, ja, es |
| both 20 | mounted | password+image | the check comes later | en, ja, es |
| both 21 | mounted | one-time-code+slider | the check comes later | en, ja, es |
| both 22 | mounted | tel+ordered-click | the check comes later | en, ja, es |
| both 23 | mounted | number+checkbox | the check comes later | en, ja, es |
| both 24 | mounted | bare+image | the check comes later | en, ja, es |
| plain 2 | top | wait | the title of a waiting page | zh, en |
| plain 4 | top | settings | words about security checks and codes | zh, en |
| plain 8 | nested | about captchas | words about CAPTCHAs | zh, en, ja, es |
| plain 21 | mounted | about captchas | words about CAPTCHAs | zh, en, ja, es |
| plain 23 | mounted | settings | words about security checks and codes | zh, en |
