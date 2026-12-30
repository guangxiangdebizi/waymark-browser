# E5a, layered set: written before the first full run (2026-12-29)

Set: seed waymark-e5a-1, fingerprint 61b37d3c3a9bce92..., 400 pages (4 classes x 25 templates x zh/en/ja/es; five layers of five templates), benchmark commit 7076e453.
Arms, each page once per arm, in the set's own order, headless Chrome of this computer:
 1. 0.41.0 (release commit 02f91843)            the candidate
 2. 0.29.0 (release commit 75907552)            the existing version named in the protocol
 3. 0.41.0 --without structure                  the protocol's ablation: only title, visible words, their amount, number of frames
 4. 0.41.0 --without code-form                  extra, not in the protocol: only the one-time-code form is not recognised
First measure: one-time-code pages held up as a check, of 100, and in how many of 25 templates. Second: checks not noticed, of 100. Then four-class accuracy and macro-F1, codes that did not reach the server.
Intervals: templates drawn again (4,000 times). Languages of one template are not independent.
Expected before looking: (a) structure lowers the codes held up in zh and en and does nothing in ja and es, where the word list knows nothing; (b) without structure almost every check in ja and es is missed.
A run that breaks off is run again from the start with the same seed and the break is reported. No page is left out.
Labels: generator only. Two people have not labelled the pages; the kit is made with --people make.

## Note, 2026-12-29 02:51, before the runs that count
The first round (benchmark 7076e453) finished arm 1 (kept as first-a0410) and stood still in arm 3 at the page otp-10: act fill never returned (waymark-next #434). No result of arm 3 was seen.
Every call now has 30 s (9f0e0654); a call that does not come back is counted. All four arms run again from the start with the same pages. Arm 1 against first-a0410 shows whether the decisions repeat.

The two benchmark commits named here are 049bddce and 4748b720 since the branch was put on top of 0.41.1.
